package io.github.isac322.keep.data

import android.app.Application
import android.content.Context
import android.util.Base64
import android.util.Log
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.Launch
import io.github.isac322.keep.core.ThreadMode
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

/** The core's `Launch`, as it is saved. */
@Serializable
data class SavedLaunch(val coreId: String, val folder: String, val agent: String, val mode: ThreadMode, val startedAt: Long = 0)

enum class FitMode { Phone, Desktop }

@Serializable
data class Settings(
    val fontSizeSp: Float = 12f,
    /** Phone: resize the program to the phone. Desktop: keep the desktop grid. */
    val fitMode: FitMode = FitMode.Phone,
    val backgroundAlerts: Boolean = true,
    val alertOnDone: Boolean = true,

    val sidebarExpanded: Boolean = false,
    val sidebarWidthDp: Float = 300f,
    val collapsedShelves: Set<String> = setOf("working", "snoozed", "settled"),

    // --- Desktop client settings (src/keep_types.ts KeepSettings, same keys and defaults) ---
    val boringSidebarEnabled: Boolean = false,
    /** repository | repository_path | separate */
    val sidebarProjectGroupingMode: String = "repository",
    /** updated_at | created_at */
    val sidebarThreadSortOrder: String = "updated_at",
    /** relative | 12h | 24h */
    val timestampFormat: String = "relative",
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
    val collapsedProjectKeys: List<String> = emptyList(),
    /** Selected project filter (unified project id), null = all projects. */
    val projectFilter: String? = null,

    // --- Key bar (mobile) ---
    /**
     * User key bar as raw JSON (decoded and validated by `ui.keybar`); null = default preset.
     * Kept raw so a bad key bar can never fail decoding the whole settings file.
     */
    val keyBar: kotlinx.serialization.json.JsonElement? = null,
    /** Key bar layout: deck | current | grid | ring | pills | rail. */
    val keyLayout: String = "deck",
    /** The Deck layout shows its key pad in place of the soft keyboard. */
    val keyPadOpen: Boolean = false,
    /** Palette overrides keyed by herdr-core identity, independent of the SSH connection. */
    val machineColors: Map<String, Int> = emptyMap(),
    /** What new threads were started with, for each project folder on each machine. The core keeps this list. */
    val launches: List<SavedLaunch> = emptyList(),
)

internal val Settings.coreLaunches get() = launches.map { Launch(it.coreId, it.folder, it.agent, it.mode, it.startedAt) }

internal fun Settings.withLaunches(launches: List<Launch>): Settings =
    copy(launches = launches.map { SavedLaunch(it.coreId, it.folder, it.agent, it.mode, it.startedAt) })

/** Whether a machine may still accept the pre-upgrade key, whichever key the last login used. */
@Serializable
internal enum class KeyUse {
    /** The old key may still be authorized. */
    Legacy,
    /** Replacing it was started; its removal isn't confirmed. */
    Switching,
    /**
     * The device key works, which says nothing about the old one. Earlier builds recorded this
     * while the old key could still be authorized.
     */
    Device,
    /** The old key was verified gone, or the user says they removed it. */
    Removed;

    companion object {
        /** Null means no login since the upgrade: nothing is known yet. */
        fun needsCleanup(use: KeyUse?, legacyKeyExists: Boolean): Boolean = when (use) {
            Legacy, Switching -> true
            Device -> legacyKeyExists
            Removed, null -> false
        }

        fun afterLogin(previous: KeyUse?, usedLegacy: Boolean, legacyKeyExists: Boolean): KeyUse = when {
            previous == Switching -> Switching
            usedLegacy -> Legacy
            previous == Removed -> Removed
            !legacyKeyExists -> Device
            // The device key working doesn't prove that the old one stopped working.
            else -> Legacy
        }
    }
}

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

    internal fun needsKeySwitch(id: String): Boolean =
        KeyUse.needsCleanup(state.value.machineKeys[id], legacyKeyFile.exists())

    /** A restored or damaged legacy file must not stop an otherwise valid device-key login. */
    @Synchronized
    internal fun legacyPrivateKey(): String? {
        if (!legacyKeyFile.isFile) return null
        return runCatching { readLegacyPrivateKey() }.onFailure {
            Log.w("KeepStore", "Cannot read the pre-upgrade SSH key: ${it.javaClass.simpleName}")
        }.getOrNull()
    }

    @Synchronized
    internal fun noteConnectionKey(entry: MachineEntry, usedLegacy: Boolean): Boolean {
        val current = state.value
        if (current.machines.none { sameSshAccount(it, entry) }) return usedLegacy
        val use = KeyUse.afterLogin(current.machineKeys[entry.id], usedLegacy, legacyKeyFile.exists())
        rememberKeyUse(entry.id, use)
        return needsKeySwitch(entry.id)
    }

    @Synchronized
    internal fun beginKeySwitch(entry: MachineEntry): String? {
        if (!needsKeySwitch(entry.id) || state.value.machines.none { sameSshAccount(it, entry) }) return null
        val legacy = legacyPrivateKey() ?: throw CoreException.KeyUnavailable()
        rememberKeyUse(entry.id, KeyUse.Switching)
        return legacy
    }

    /** The machine no longer accepts the old key: verified by the core, or confirmed by the user. */
    @Synchronized
    internal fun finishKeySwitch(entry: MachineEntry) {
        if (state.value.machines.none { sameSshAccount(it, entry) }) return
        rememberKeyUse(entry.id, KeyUse.Removed)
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
        if (!legacyKeyFile.exists() || current.machines.any { current.machineKeys[it.id] != KeyUse.Removed }) return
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
