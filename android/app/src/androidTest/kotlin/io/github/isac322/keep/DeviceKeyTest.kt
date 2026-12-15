package io.github.isac322.keep

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.data.DeviceKey
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Requires a screen lock and an expired authentication window. Works with any Keystore security level. */
@RunWith(AndroidJUnit4::class)
class DeviceKeyTest {
    @Test
    fun publicKeyIsP256AndSigningNeedsAuth() {
        val key = DeviceKey(InstrumentationRegistry.getInstrumentation().targetContext)
        val line = key.publicKeyInfo().openssh
        assertTrue(line, line.startsWith("ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY"))
        val locked = runCatching { key.sign(byteArrayOf(1, 2, 3)) }.exceptionOrNull()
        assertTrue("signing without authentication must report KeyLocked, got $locked", locked is CoreException.KeyLocked)
    }
}
