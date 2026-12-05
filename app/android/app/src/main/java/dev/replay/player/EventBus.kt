package dev.replay.player

import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Process-local event bus between the playback/tracking/download code and the Capacitor
 * plugin. Everything is delivered on the main thread; the plugin turns it into
 * notifyListeners() calls. Events are dropped when no plugin is attached, which is what we
 * want while the WebView is gone (the service keeps playing and tracking regardless).
 */
object EventBus {
    interface Listener {
        fun onState(json: JSONObject) {}
        fun onQueue(json: JSONObject) {}
        fun onPlay(json: JSONObject) {}
        fun onDownloads(json: JSONObject) {}
        fun onNetwork(json: JSONObject) {}
        fun onLevels(json: JSONObject) {}
        fun onSync(json: JSONObject) {}
        fun onUpdate(json: JSONObject) {}
        fun onToast(json: JSONObject) {}
        fun onCastDevices(json: JSONObject) {}
    }

    private val listeners = CopyOnWriteArrayList<Listener>()
    private val main = Handler(Looper.getMainLooper())

    fun addListener(listener: Listener) {
        if (!listeners.contains(listener)) listeners.add(listener)
    }

    fun removeListener(listener: Listener) {
        listeners.remove(listener)
    }

    fun emitState(json: JSONObject) = dispatch { it.onState(json) }
    fun emitQueue(json: JSONObject) = dispatch { it.onQueue(json) }
    fun emitPlay(json: JSONObject) = dispatch { it.onPlay(json) }
    fun emitDownloads(json: JSONObject) = dispatch { it.onDownloads(json) }
    fun emitNetwork(json: JSONObject) = dispatch { it.onNetwork(json) }
    fun emitLevels(json: JSONObject) = dispatch { it.onLevels(json) }
    fun emitSync(json: JSONObject) = dispatch { it.onSync(json) }
    fun emitUpdate(json: JSONObject) = dispatch { it.onUpdate(json) }
    fun emitToast(json: JSONObject) = dispatch { it.onToast(json) }
    fun emitCastDevices(json: JSONObject) = dispatch { it.onCastDevices(json) }

    private fun dispatch(block: (Listener) -> Unit) {
        if (listeners.isEmpty()) return
        if (Looper.myLooper() == Looper.getMainLooper()) {
            listeners.forEach { block(it) }
        } else {
            main.post { listeners.forEach { block(it) } }
        }
    }
}
