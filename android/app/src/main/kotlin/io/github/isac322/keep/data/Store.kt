package io.github.isac322.keep.data

import android.app.Application
import android.content.Context
import android.util.Base64
import android.util.Log
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.legacyPublicKeyOf
import java.io.File
import java.io.IOException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable

@Serializable
data class MachineEntry(
    val id: String,
    val label: String,
    val host: String,
    val port: Int = 22,
    val user: String,
    val pinnedHostKey: String? = null,
)

enum class FitMode { Phone, Desktop }

@Serializable
data class Settings(
    val fontSizeSp: Float = 12f,
    /** Phone: resize the program to the phone. Desktop: keep the desktop grid. */
    val fitMode: FitMode = FitMode.Phone,
    val backgroundAlerts: Boolean = true,
    val alertOnDone: Boolean = true,

    // --- Sidebar layout (mobile) ---
    val sidebarCollapsed: Boolean = false,
    /** Two-pane sidebar width; null = default for the window width. */
    val sidebarWidthDp: Int? = null,

    // --- Desktop client settings (src/keep_types.ts KeepSettings, same keys and defaults) ---
    val boringSidebarEnabled: Boolean = false,
    /** repository | repository_path | separate */
    val sidebarProjectGroupingMode: String = "repository",
    val boringSidebarMultilineRows: Boolean = false,
    val sidebarWorkingShelfEnabled: Boolean = true,
    /** updated_at | created_at */
    val sidebarThreadSortOrder: String = "updated_at",
    /** relative | 12h | 24h */
    val timestampFormat: String = "relative",
    val uxGroupAttention: Boolean = false,
    val uxHighlightNeedsYou: Boolean = false,
    /** rail | surface | ring */
    val uxSelectionStyle: String = "rail",
    val uxCompactRows: Boolean = false,
    val uxQuietChrome: Boolean = false,
    /** system | dark | light (device appearance on mobile) */
    val appearance: String = "system",
    /** system | en | ko */
    val language: String = "system",
    val showRepoFavicons: Boolean = true,
    /** auto | header | overlay */
    val subtabsPlacement: String = "auto",
    val confirmThreadUnpin: Boolean = false,
    val confirmThreadArchive: Boolean = false,
    val confirmThreadDelete: Boolean = true,
    /** Shelf id → collapsed. Desktop default: snoozed and settled collapsed. */
    val collapsedShelves: Map<String, Boolean> = mapOf("snoozed" to true, "settled" to true),
    val collapsedProjectKeys: List<String> = emptyList(),
    /** Selected project filter (unified project id), null = all projects. */
    val projectFilter: String? = null,

    // --- Key bar (mobile) ---
    /**
     * User key bar as raw JSON (decoded and validated by `ui.keybar`); null = default preset.
     * Kept raw so a bad key bar can never fail decoding the whole settings file.
     */
    val keyBar: kotlinx.serialization.json.JsonElement? = null,
)

@Serializable
private enum class KeyUse { Legacy, Switching, Device }

@Serializable
private data class Persisted(
    val machines: List<MachineEntry> = emptyList(),
    val settings: Settings = Settings(),
    val machineKeys: Map<String, KeyUse> = emptyMap(),
)

/** Machines, settings, and migration progress; the device SSH identity lives in Keystore. */
class Store(context: Context) {
    internal val application = context.applicationContext as Application
    internal val deviceKey = DeviceKey(application)
    private val file = File(context.filesDir, "keep.json")
    private val legacyKeyFile = File(context.filesDir, "id_ed25519.enc")
    private val state = MutableStateFlow(load())

    val machines: StateFlow<List<MachineEntry>> get() = _machines.asStateFlow()
    private val _machines = MutableStateFlow(state.value.machines)
    val settings: StateFlow<Settings> get() = _settings.asStateFlow()
    private val _settings = MutableStateFlow(state.value.settings)

    private fun load(): Persisted = runCatching {
        json.decodeFromString(Persisted.serializer(), file.readText())
    }.getOrDefault(Persisted())

    private fun save(p: Persisted) {
        val tmp = File(file.path + ".tmp")
        tmp.writeText(json.encodeToString(Persisted.serializer(), p))
        if (!tmp.renameTo(file)) throw IOException("Could not save Keep settings")
        state.value = p
        _machines.value = p.machines
        _settings.value = p.settings
    }

    @Synchronized
    fun upsertMachine(m: MachineEntry) {
        val current = state.value
        val list = current.machines.filterNot { it.id == m.id } + m
        val keys = if (current.machines.any { sameSshAccount(it, m) }) current.machineKeys else current.machineKeys - m.id
        save(current.copy(machines = list.sortedBy { it.label.lowercase() }, machineKeys = keys))
    }

    @Synchronized
    fun removeMachine(id: String) {
        val current = state.value
        if (current.machines.none { it.id == id }) return
        save(current.copy(machines = current.machines.filterNot { it.id == id }, machineKeys = current.machineKeys - id))
        retireUnusedLegacyKey(allowEmpty = true)
    }

    @Synchronized
    fun updateSettings(f: (Settings) -> Settings) = save(state.value.copy(settings = f(state.value.settings)))

    internal fun needsKeySwitch(id: String): Boolean = when (state.value.machineKeys[id]) {
        KeyUse.Legacy, KeyUse.Switching -> true
        else -> false
    }

    /** A restored or damaged legacy file must not stop an otherwise valid device-key login. */
    @Synchronized
    internal fun legacyPrivateKey(): String? {
        if (!legacyKeyFile.isFile) return null
        return runCatching { readLegacyPrivateKey() }.onFailure {
            Log.w("KeepStore", "Cannot read the pre-upgrade SSH key", it)
        }.getOrNull()
    }

    @Synchronized
    internal fun noteConnectionKey(entry: MachineEntry, usedLegacy: Boolean): Boolean {
        val current = state.value
        if (current.machines.none { sameSshAccount(it, entry) }) return usedLegacy
        return when (current.machineKeys[entry.id]) {
            KeyUse.Switching -> true // A verified login alone doesn't prove the old line was removed.
            else -> {
                rememberKeyUse(entry.id, if (usedLegacy) KeyUse.Legacy else KeyUse.Device)
                if (!usedLegacy) retireUnusedLegacyKey()
                usedLegacy
            }
        }
    }

    @Synchronized
    internal fun beginKeySwitch(entry: MachineEntry): String? {
        if (!needsKeySwitch(entry.id) || state.value.machines.none { sameSshAccount(it, entry) }) return null
        val legacy = legacyPrivateKey() ?: throw CoreException.KeyUnavailable()
        val publicLine = legacyPublicKeyOf(legacy)
        rememberKeyUse(entry.id, KeyUse.Switching)
        return publicLine
    }

    @Synchronized
    internal fun finishKeySwitch(entry: MachineEntry) {
        if (state.value.machines.none { sameSshAccount(it, entry) }) return
        rememberKeyUse(entry.id, KeyUse.Device)
        retireUnusedLegacyKey()
    }

    private fun rememberKeyUse(id: String, key: KeyUse) {
        val current = state.value
        if (current.machineKeys[id] != key) save(current.copy(machineKeys = current.machineKeys + (id to key)))
    }

    @Synchronized
    internal fun retireUnusedLegacyKey(allowEmpty: Boolean = false) {
        val current = state.value
        if (!allowEmpty && current.machines.isEmpty()) return
        if (!legacyKeyFile.exists() || current.machines.any { current.machineKeys[it.id] != KeyUse.Device }) return
        if (!legacyKeyFile.delete()) {
            Log.w("KeepStore", "Cannot remove the unused pre-upgrade SSH key")
            return
        }
        runCatching { legacyKeyStore().deleteEntry(LEGACY_WRAP_ALIAS) }.onFailure {
            Log.w("KeepStore", "Cannot remove the unused pre-upgrade key wrapper", it)
        }
    }

    private fun sameSshAccount(a: MachineEntry, b: MachineEntry): Boolean =
        a.id == b.id && a.host == b.host && a.port == b.port && a.user == b.user && a.pinnedHostKey == b.pinnedHostKey

    private fun readLegacyPrivateKey(): String {
        val wrap = legacyKeyStore().getEntry(LEGACY_WRAP_ALIAS, null) as? KeyStore.SecretKeyEntry
            ?: throw IOException("The pre-upgrade SSH key wrapper is missing")
        val blob = Base64.decode(legacyKeyFile.readText(), Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, wrap.secretKey, GCMParameterSpec(128, blob, 0, 12))
        val plain = cipher.doFinal(blob, 12, blob.size - 12)
        return try {
            plain.decodeToString()
        } finally {
            plain.fill(0)
        }
    }

    private fun legacyKeyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private companion object {
        const val LEGACY_WRAP_ALIAS = "keep-ssh-key-wrap"
    }
}
