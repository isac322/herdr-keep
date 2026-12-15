package io.github.isac322.keep.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import io.github.isac322.keep.core.generateEd25519Key
import io.github.isac322.keep.core.publicKeyOf
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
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
private data class Persisted(
    val machines: List<MachineEntry> = emptyList(),
    val settings: Settings = Settings(),
)

/** Machines and settings in a JSON file; the SSH key encrypted with an Android Keystore key. */
class Store(context: Context) {
    private val file = File(context.filesDir, "keep.json")
    private val keyFile = File(context.filesDir, "id_ed25519.enc")
    private val state = MutableStateFlow(load())

    val machines: StateFlow<List<MachineEntry>> get() = _machines.asStateFlow()
    private val _machines = MutableStateFlow(state.value.machines)
    val settings: StateFlow<Settings> get() = _settings.asStateFlow()
    private val _settings = MutableStateFlow(state.value.settings)

    private fun load(): Persisted = runCatching {
        json.decodeFromString(Persisted.serializer(), file.readText())
    }.getOrDefault(Persisted())

    @Synchronized
    private fun save(p: Persisted) {
        state.value = p
        _machines.value = p.machines
        _settings.value = p.settings
        val tmp = File(file.path + ".tmp")
        tmp.writeText(json.encodeToString(Persisted.serializer(), p))
        tmp.renameTo(file)
    }

    fun upsertMachine(m: MachineEntry) {
        val list = state.value.machines.filterNot { it.id == m.id } + m
        save(state.value.copy(machines = list.sortedBy { it.label.lowercase() }))
    }

    fun removeMachine(id: String) = save(state.value.copy(machines = state.value.machines.filterNot { it.id == id }))

    fun updateSettings(f: (Settings) -> Settings) = save(state.value.copy(settings = f(state.value.settings)))

    // --- SSH identity ---------------------------------------------------------

    private val alias = "keep-ssh-key-wrap"

    private fun wrapKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private var cachedKey: String? = null

    /** The phone's private key (OpenSSH PEM), generated on first use. */
    @Synchronized
    fun privateKey(): String {
        cachedKey?.let { return it }
        val key = if (keyFile.exists()) {
            val blob = Base64.decode(keyFile.readText(), Base64.NO_WRAP)
            val iv = blob.copyOfRange(0, 12)
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, wrapKey(), GCMParameterSpec(128, iv))
            String(c.doFinal(blob, 12, blob.size - 12))
        } else {
            val model = android.os.Build.MODEL.replace(' ', '-')
            val kp = generateEd25519Key("keep-android@$model")
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.ENCRYPT_MODE, wrapKey())
            val enc = c.iv + c.doFinal(kp.privateOpenssh.toByteArray())
            keyFile.writeText(Base64.encodeToString(enc, Base64.NO_WRAP))
            kp.privateOpenssh
        }
        cachedKey = key
        return key
    }

    fun publicKey(): String = publicKeyOf(privateKey())
}
