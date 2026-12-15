package io.github.isac322.keep.ui

import android.app.Activity
import android.app.Application
import android.app.KeyguardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import io.github.isac322.keep.MainActivity
import io.github.isac322.keep.R
import io.github.isac322.keep.core.CoreException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Shares one timed-key authorization across all connections, using only a resumed activity. */
internal class BiometricGate(
    application: Application,
    private val scope: CoroutineScope,
    private val probe: () -> Unit,
    private val onResumed: () -> Unit,
    private val onUnlocked: () -> Unit,
) : Application.ActivityLifecycleCallbacks {
    private class Attempt(val result: CompletableDeferred<Boolean> = CompletableDeferred()) {
        var host: FragmentActivity? = null
        var showingBiometric = false
        var showingCredential = false
    }

    // Activity lifecycle and all attempt state are main-thread confined.
    private var resumed: FragmentActivity? = null
    private var attempt: Attempt? = null
    private var automaticBlocked = false
    private var credentialLauncher: ActivityResultLauncher<Intent>? = null
    private var credentialHost: FragmentActivity? = null

    init { application.registerActivityLifecycleCallbacks(this) }

    suspend fun unlock(explicit: Boolean = false): Boolean = withContext(Dispatchers.Main.immediate) {
        attempt?.let { return@withContext it.result.await() }
        val activity = resumed ?: return@withContext false
        if (!explicit && automaticBlocked) return@withContext false
        val next = Attempt().also { it.host = activity; attempt = it }
        // The first caller may leave while another machine is still awaiting the same prompt.
        scope.launch(Dispatchers.Main.immediate) { begin(next, activity) }
        next.result.await()
    }

    private suspend fun begin(next: Attempt, activity: FragmentActivity) {
        val needsPrompt = try {
            withContext(Dispatchers.IO) { probe() }
            false
        } catch (_: CoreException.KeyLocked) {
            true
        } catch (_: CoreException) {
            finish(next, false, blockAutomatic = false)
            return
        }
        if (attempt !== next) return
        if (!needsPrompt) {
            finish(next, true)
        } else if (resumed !== activity || activity.isFinishing || activity.supportFragmentManager.isStateSaved) {
            finish(next, false, blockAutomatic = false)
        } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            // Android 10 requires device-credential confirmation to authorize this timed key.
            confirmDeviceCredential(next, activity)
        } else {
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle(activity.getString(R.string.bio_unlock_title))
                .setSubtitle(activity.getString(R.string.bio_unlock_subtitle))
                .setAllowedAuthenticators(BIOMETRIC_STRONG or DEVICE_CREDENTIAL)
                .build()
            next.showingBiometric = true
            prompt(activity, next).authenticate(info)
        }
    }

    private fun prompt(activity: FragmentActivity, next: Attempt) =
        BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                verifyAuthorization(next)
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                val cancelledInBackground = errorCode == BiometricPrompt.ERROR_CANCELED && resumed == null
                finish(next, false, blockAutomatic = !cancelledInBackground)
            }
        })

    @Suppress("DEPRECATION") // Credential confirmation for API 29 only.
    private fun confirmDeviceCredential(next: Attempt, activity: FragmentActivity) {
        val intent = activity.getSystemService(KeyguardManager::class.java)?.createConfirmDeviceCredentialIntent(
            activity.getString(R.string.bio_unlock_title), activity.getString(R.string.bio_unlock_credential_subtitle),
        )
        val launcher = credentialLauncher.takeIf { credentialHost === activity }
        if (intent == null || launcher == null) {
            finish(next, false)
            return
        }
        next.showingCredential = true
        launcher.launch(intent)
    }

    private fun verifyAuthorization(next: Attempt) {
        scope.launch(Dispatchers.Main.immediate) {
            val usable = try {
                withContext(Dispatchers.IO) { probe() }
                true
            } catch (_: CoreException) {
                false
            }
            finish(next, usable)
        }
    }

    private fun finish(next: Attempt, success: Boolean, blockAutomatic: Boolean = true) {
        if (attempt !== next) return
        attempt = null
        automaticBlocked = !success && blockAutomatic
        next.result.complete(success)
        if (success) onUnlocked()
    }

    override fun onActivityPostCreated(activity: Activity, savedInstanceState: Bundle?) {
        if (activity !is MainActivity) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            credentialHost = activity
            credentialLauncher = activity.activityResultRegistry.register(
                "keep-ssh-credential", activity, ActivityResultContracts.StartActivityForResult(),
            ) { result ->
                attempt?.takeIf { it.showingCredential }?.let {
                    if (result.resultCode == Activity.RESULT_OK) verifyAuthorization(it) else finish(it, false)
                }
            }
        }
        attempt?.takeIf { it.host == null }?.let {
            // AndroidX retains an active prompt across config changes; bind its callback to the new activity.
            it.host = activity
            if (it.showingBiometric) prompt(activity, it)
        }
    }

    override fun onActivityPostResumed(activity: Activity) {
        if (activity !is MainActivity) return
        resumed = activity
        onResumed()
    }

    override fun onActivityPaused(activity: Activity) {
        if (resumed === activity) resumed = null
    }

    override fun onActivityStopped(activity: Activity) {
        if (activity is MainActivity && !activity.isChangingConfigurations && attempt == null) {
            automaticBlocked = false
        }
    }

    override fun onActivityDestroyed(activity: Activity) {
        if (credentialHost === activity) {
            credentialHost = null
            credentialLauncher = null
        }
        val next = attempt?.takeIf { it.host === activity } ?: return
        if (activity.isChangingConfigurations && (next.showingBiometric || next.showingCredential)) {
            next.host = null
        } else {
            finish(next, false, blockAutomatic = false)
        }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
}
