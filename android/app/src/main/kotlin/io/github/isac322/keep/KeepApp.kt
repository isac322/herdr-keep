package io.github.isac322.keep

import android.app.Application
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.Network
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import io.github.isac322.keep.core.initCore
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.data.Store
import io.github.isac322.keep.notify.WatchService
import io.github.isac322.keep.ui.K
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import java.io.File

class KeepApp : Application() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    lateinit var store: Store
        private set
    lateinit var hub: Hub
        private set

    /** Session key whose terminal is on screen (no alert for it). */
    val visibleSession = MutableStateFlow<String?>(null)
    val inForeground = MutableStateFlow(false)

    override fun onCreate() {
        super.onCreate()
        initCore()
        io.github.isac322.keep.term.TermFonts.init(resources)
        store = Store(this)
        val settings = store.settings.value
        LocaleSupport.migrate(this, settings.language)
        val systemDark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        K.applyAppearance(settings.appearance, systemDark)
        hub = Hub(store, scope)
        // Left behind by pre-release builds.
        scope.launch(Dispatchers.IO) { File(filesDir, "diag").deleteRecursively() }

        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                inForeground.value = true
                hub.verifyAll()
            }

            override fun onStop(owner: LifecycleOwner) {
                inForeground.value = false
            }
        })
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    hub.network.value = network
                    hub.verifyAll()
                }

                override fun onLost(network: Network) {
                    hub.network.value = null
                }
            },
        )
        WatchService.sync(this)
    }
}
