package io.github.isac322.keep.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R

@Composable
internal fun NetworkPermissionNotice() {
    if (Build.VERSION.SDK_INT >= 37) {
        PermissionNotice(Manifest.permission.ACCESS_LOCAL_NETWORK, R.string.mc_nearby_permission, R.string.allow_nearby)
    }
}

@Composable
internal fun NotificationPermissionNotice() {
    if (Build.VERSION.SDK_INT >= 33) {
        PermissionNotice(Manifest.permission.POST_NOTIFICATIONS, R.string.alerts_permission_help, R.string.allow_alerts)
    }
}

@Composable
private fun PermissionNotice(permission: String, explanation: Int, action: Int) {
    val context = LocalContext.current
    fun granted() = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    var allowed by remember(permission) { mutableStateOf(granted()) }
    var declined by rememberSaveable(permission) { mutableStateOf(false) }
    fun update(grant: Boolean) {
        if (grant && !allowed && permission == Manifest.permission.ACCESS_LOCAL_NETWORK) {
            (context.applicationContext as KeepApp).hub.verifyAll()
        }
        allowed = grant
    }
    LifecycleResumeEffect(permission) {
        update(granted())
        onPauseOrDispose { }
    }
    if (allowed) return
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { grant ->
        declined = !grant
        update(grant)
    }
    Column(
        Modifier.padding(bottom = 16.dp).fillMaxWidth().background(K.wash(K.blocked), KShape.panel).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(stringResource(explanation), color = K.fg, fontSize = 14.sp)
        KButton(stringResource(if (declined) R.string.mc_open_permissions else action), {
            if (declined) {
                context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
            } else request.launch(permission)
        })
    }
}
