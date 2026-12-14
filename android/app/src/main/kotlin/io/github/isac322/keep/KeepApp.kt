package io.github.isac322.keep

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import io.github.isac322.keep.core.initCore
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.data.Store
import io.github.isac322.keep.notify.WatchService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow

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
        hub = Hub(store, scope)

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
                override fun onAvailable(network: Network) = hub.verifyAll()
            },
        )
        WatchService.sync(this)
    }
}
