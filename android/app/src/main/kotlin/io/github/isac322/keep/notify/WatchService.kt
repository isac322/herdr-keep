package io.github.isac322.keep.notify

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.LocaleSupport
import io.github.isac322.keep.MainActivity
import io.github.isac322.keep.R
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.labelRes
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * Keeps the SSH connections alive while the app is in the background and
 * posts an alert when a thread needs you or finishes a turn.
 */
class WatchService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val configurationChanges = MutableStateFlow(0)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val app = application as KeepApp
        var language = app.store.settings.value.language
        var systemLocales = resources.configuration.locales
        var strings = LocaleSupport.wrap(this, language)
        channels(strings)
        ServiceCompat.startForeground(
            this,
            ONGOING_ID,
            ongoing(strings, strings.getString(R.string.nf_connecting)),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
        )
        val alerts = Alerts(this)
        val notifications = getSystemService(NotificationManager::class.java)
        var unlockNotice: String? = null
        scope.launch {
            combine(app.hub.state, app.store.settings, app.visibleSession, app.inForeground, configurationChanges) { s, set, vis, fg, _ ->
                val locales = resources.configuration.locales
                if (language != set.language || systemLocales != locales) {
                    language = set.language
                    systemLocales = locales
                    strings = LocaleSupport.wrap(this@WatchService, language)
                    channels(strings)
                }
                alerts.update(s, set.alertOnDone, if (fg) vis else null, strings)
                val needsUnlock = !fg && s.machines.any { it.snap.status == ConnStatus.KeyLocked } &&
                    (android.os.Build.VERSION.SDK_INT < 33 ||
                        ContextCompat.checkSelfPermission(this@WatchService, Manifest.permission.POST_NOTIFICATIONS) ==
                        PackageManager.PERMISSION_GRANTED)
                val notice = if (needsUnlock) strings.getString(R.string.bio_unlock_notification) else null
                if (notice != unlockNotice) {
                    if (notice == null) {
                        notifications.cancel(UNLOCK_TAG, UNLOCK_ID)
                    } else {
                        notifications.notify(UNLOCK_TAG, UNLOCK_ID, unlockNotification(notice))
                    }
                    unlockNotice = notice
                }
                val online = s.machines.count { it.snap.status is ConnStatus.Online }
                val need = s.sessions.count { it.needsYou }
                val working = s.sessions.count { it.working && it.shelf.ordinal <= 1 }
                buildString {
                    append(strings.getString(R.string.nf_online_count, online, s.machines.size))
                    if (need > 0) append(" · ").append(strings.resources.getQuantityString(R.plurals.nf_need_count, need, need))
                    if (working > 0) append(" · ").append(strings.getString(R.string.nf_working_count, working))
                }
            }.collect { text ->
                notifications.notify(ONGOING_ID, ongoing(strings, text))
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        configurationChanges.value += 1
    }

    override fun onDestroy() {
        scope.cancel()
        getSystemService(NotificationManager::class.java).cancel(UNLOCK_TAG, UNLOCK_ID)
        super.onDestroy()
    }

    private fun unlockNotification(title: String): Notification =
        NotificationCompat.Builder(this, CH_ALERT)
            .setSmallIcon(R.drawable.ic_stat_keep)
            .setContentTitle(title)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setContentIntent(openIntent(this, null))
            .build()

    private fun ongoing(strings: Context, text: String): Notification =
        NotificationCompat.Builder(this, CH_ONGOING)
            .setSmallIcon(R.drawable.ic_stat_keep)
            .setContentTitle(strings.getString(R.string.nf_keep))
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent(this, null))
            .build()

    companion object {
        const val CH_ONGOING = "keep.connection"
        const val CH_ALERT = "keep.attention"
        const val CH_DONE = "keep.done"
        private const val ONGOING_ID = 1
        private const val UNLOCK_TAG = "keep.ssh-key"
        private const val UNLOCK_ID = 1

        fun channels(ctx: Context) {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(
                NotificationChannel(CH_ONGOING, ctx.getString(R.string.nf_connection), NotificationManager.IMPORTANCE_MIN).apply {
                    description = ctx.getString(R.string.nf_connection_desc)
                },
            )
            nm.createNotificationChannel(
                NotificationChannel(CH_ALERT, ctx.getString(R.string.nf_attention), NotificationManager.IMPORTANCE_HIGH).apply {
                    description = ctx.getString(R.string.nf_attention_desc)
                },
            )
            nm.createNotificationChannel(
                NotificationChannel(CH_DONE, ctx.getString(R.string.nf_done), NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = ctx.getString(R.string.nf_done_desc)
                },
            )
        }

        fun openIntent(ctx: Context, sessionKey: String?): PendingIntent {
            val i = (if (sessionKey == null) Intent(ctx, MainActivity::class.java)
                else Intent().setClassName(ctx, MainActivity.THREAD_LINK))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            if (sessionKey != null) i.putExtra(MainActivity.EXTRA_SESSION, sessionKey)
            return PendingIntent.getActivity(
                ctx,
                sessionKey?.hashCode() ?: 0,
                i,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        }

        /** Start or stop the service to match settings. */
        fun sync(ctx: Context) {
            val app = ctx.applicationContext as KeepApp
            val want = app.store.settings.value.backgroundAlerts && app.store.machines.value.isNotEmpty()
            val i = Intent(ctx, WatchService::class.java)
            if (!want) {
                ctx.stopService(i)
                return
            }
            try {
                ContextCompat.startForegroundService(ctx, i)
            } catch (e: IllegalStateException) {
                // Not allowed from the background; the next foreground start retries.
                android.util.Log.w("KeepWatch", "foreground service not started", e)
            }
        }
    }
}

/** Turns session transitions into notifications. */
class Alerts(private val ctx: Context) {
    private val seen = HashMap<String, Pair<Boolean, Long>>()
    /**
     * core id → connection of each machine whose threads were listed before. What a machine
     * already had when it was first listed is no news; a new thread there is.
     */
    private val known = HashMap<String, String>()

    fun update(state: HubState, alertOnDone: Boolean, visible: String?, strings: Context = ctx) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        val allowed = nm.areNotificationsEnabled()
        // A machine that is removed and added again starts over.
        known.values.retainAll(state.machines.mapTo(hashSetOf()) { it.entry.id })
        for (s in state.sessions) {
            val prev = seen[s.key]
            val now = s.needsYou to s.lastTurn
            seen[s.key] = now
            if (s.coreId !in known || !allowed) continue
            if (s.key == visible) {
                nm.cancel(s.key.hashCode())
                continue
            }
            val becameNeedy = now.first && prev?.first != true
            val finished = alertOnDone && prev != null && !s.working && now.second > prev.second && !s.needsYou &&
                s.shelf.ordinal <= 1
            if (!becameNeedy && !finished) {
                if (!now.first && prev?.first == true) nm.cancel(s.key.hashCode())
                continue
            }
            val status = strings.getString(if (becameNeedy) s.attention.labelRes else R.string.st_status_done)
            val title = strings.getString(R.string.nf_alert_title, status, s.title)
            val channel = if (becameNeedy) WatchService.CH_ALERT else WatchService.CH_DONE
            val lockScreen = NotificationCompat.Builder(ctx, channel)
                .setSmallIcon(R.drawable.ic_stat_keep)
                .setContentTitle(strings.getString(if (becameNeedy) R.string.nf_attention_desc else R.string.nf_done_desc))
                .build()
            val n = NotificationCompat.Builder(ctx, channel)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(lockScreen)
                .setSmallIcon(R.drawable.ic_stat_keep)
                .setContentTitle(title)
                .setContentText(listOfNotNull(s.agent, s.machineName).joinToString(" · "))
                // Android would offer to open a machine name such as 10.0.0.2 as a link.
                .setAllowSystemGeneratedContextualActions(false)
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setContentIntent(WatchService.openIntent(ctx, s.key))
                .build()
            nm.notify(s.key.hashCode(), n)
        }
        for (route in state.cores) known[route.coreId] = route.connId
    }
}
