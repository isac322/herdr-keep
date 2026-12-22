package io.github.isac322.keep.data

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.security.keystore.UserNotAuthenticatedException
import android.util.Log
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.KeySigner
import io.github.isac322.keep.core.encodeDevicePublicKey
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal enum class DeviceKeySecurity { StrongBox, TrustedEnvironment, Hardware, Software, Unknown }

internal data class DeviceKeyInfo(val openssh: String, val security: DeviceKeySecurity, val generation: Long)

/** The private key is a Keystore handle. Only the public line and DER signatures cross UniFFI. */
internal class DeviceKey(private val context: Context) : KeySigner {
    private data class Identity(val privateKey: PrivateKey, val publicKey: DeviceKeyInfo)

    private var identity: Identity? = null
    private var invalidAlias = false
    private val _generation = MutableStateFlow(0L)
    val generation = _generation.asStateFlow()

    override fun publicKeyOpenssh(): String = publicKeyInfo().openssh

    @Synchronized
    fun publicKeyInfo(): DeviceKeyInfo = keystore { identity().publicKey }

    @Synchronized
    override fun sign(data: ByteArray): ByteArray = keystore {
        Signature.getInstance("SHA256withECDSA").run {
            initSign(identity().privateKey)
            update(data)
            sign()
        }
    }

    // Finish a real operation so the Keystore checks the timed authorization and releases its slot.
    fun probe() { sign(PROBE) }

    private fun identity(): Identity {
        identity?.let { return it }
        val store = openKeyStore()
        // Never publish the invalid key if deletion previously failed.
        if (invalidAlias) deleteInvalidAlias(store)
        val pair = if (store.containsAlias(ALIAS)) {
            KeyPair(store.getCertificate(ALIAS).publicKey, store.getKey(ALIAS, null) as PrivateKey)
        } else if (context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)) {
            try {
                generate(strongBox = true)
            } catch (_: StrongBoxUnavailableException) {
                generate(strongBox = false)
            }
        } else {
            generate(strongBox = false)
        }
        val info = KeyFactory.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER)
            .getKeySpec(pair.private, KeyInfo::class.java)

        val point = (pair.public as ECPublicKey).w
        val sec1 = ByteArray(65)
        sec1[0] = 4
        fun coordinate(bytes: ByteArray, end: Int) {
            val start = (bytes.size - 32).coerceAtLeast(0)
            bytes.copyInto(sec1, end - (bytes.size - start), start)
        }
        coordinate(point.affineX.toByteArray(), 33)
        coordinate(point.affineY.toByteArray(), 65)
        val model = Build.MODEL.replace(Regex("[^a-zA-Z0-9._-]"), "-")
        val publicKey = DeviceKeyInfo(
            encodeDevicePublicKey(sec1, "keep-android@$model"), securityLevel(info), generation.value,
        )
        return Identity(pair.private, publicKey).also { identity = it }
    }

    @Suppress("DEPRECATION") // API 29–30 only report whether the key is hardware-backed.
    private fun securityLevel(info: KeyInfo): DeviceKeySecurity {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return if (info.isInsideSecureHardware) DeviceKeySecurity.Hardware else DeviceKeySecurity.Software
        }
        return when (info.securityLevel) {
            KeyProperties.SECURITY_LEVEL_STRONGBOX -> DeviceKeySecurity.StrongBox
            KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> DeviceKeySecurity.TrustedEnvironment
            KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE -> DeviceKeySecurity.Hardware
            KeyProperties.SECURITY_LEVEL_SOFTWARE -> DeviceKeySecurity.Software
            else -> DeviceKeySecurity.Unknown
        }
    }

    @Suppress("DEPRECATION") // API 29 uses the older timed key authorization API.
    private fun generate(strongBox: Boolean): KeyPair {
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true)
            .setIsStrongBoxBacked(strongBox)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            spec.setUserAuthenticationParameters(
                AUTH_SECONDS,
                KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
            )
        } else {
            spec.setUserAuthenticationValidityDurationSeconds(AUTH_SECONDS)
        }
        return KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER).run {
            initialize(spec.build())
            generateKeyPair()
        }
    }

    private fun openKeyStore(): KeyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }

    private fun deleteInvalidAlias(store: KeyStore) {
        store.deleteEntry(ALIAS)
        invalidAlias = false
    }

    private fun retireInvalidatedKey() {
        if (invalidAlias) return
        identity = null
        invalidAlias = true
        _generation.value += 1
        try {
            deleteInvalidAlias(openKeyStore())
        } catch (e: Exception) {
            Log.w("KeepDeviceKey", "Cannot delete the invalidated SSH key", e)
        }
    }

    private inline fun <T> keystore(operation: () -> T): T {
        try {
            return operation()
        } catch (e: Exception) {
            var locked = false
            for (cause in generateSequence<Throwable>(e) { it.cause }) {
                when (cause) {
                    is KeyPermanentlyInvalidatedException -> {
                        retireInvalidatedKey()
                        // End this attempt: its SSH handshake may have advertised the old key.
                        throw CoreException.KeyUnavailable()
                    }
                    is UserNotAuthenticatedException -> locked = true
                }
            }
            if (locked) throw CoreException.KeyLocked()
            if (e !is GeneralSecurityException && e !is ProviderException && e !is IOException && e !is IllegalStateException) {
                throw e
            }
            Log.w("KeepDeviceKey", "Cannot use the Android Keystore SSH key", e)
            throw CoreException.KeyUnavailable()
        }
    }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val ALIAS = "keep-ssh-v2"
        const val AUTH_SECONDS = 300
        val PROBE = ByteArray(0)
    }
}
