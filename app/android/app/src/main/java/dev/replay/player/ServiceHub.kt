package dev.replay.player

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

/**
 * Gives the plugin access to the running PlaybackService instance.
 *
 * The MediaSessionService cannot be bound with a plain Intent (Media3 owns onBind), so the
 * service is started and publishes itself here. While music plays Media3 keeps it in the
 * foreground, which is what lets playback survive the activity being closed.
 */
object ServiceHub {
    private val main = Handler(Looper.getMainLooper())

    @Volatile
    private var service: PlaybackService? = null

    fun attach(playbackService: PlaybackService) {
        service = playbackService
    }

    fun detach(playbackService: PlaybackService) {
        if (service === playbackService) service = null
    }

    /** The running service, without starting one. */
    fun current(): PlaybackService? = service

    fun ensure(context: Context) {
        if (service != null) return
        try {
            val intent = Intent(context.applicationContext, PlaybackService::class.java)
            context.applicationContext.startService(intent)
        } catch (_: Exception) {
            // Starting a service from the background is restricted; the caller will get a
            // clear "service unavailable" rejection instead.
        }
    }

    /**
     * Runs [block] on the main thread with the service, or with null after [timeoutMs] if it
     * never came up.
     */
    fun withService(
        context: Context,
        timeoutMs: Long = 5000L,
        block: (PlaybackService?) -> Unit,
    ) {
        val appContext = context.applicationContext
        val deliver: (PlaybackService?) -> Unit = { svc ->
            if (Looper.myLooper() == Looper.getMainLooper()) {
                block(svc)
            } else {
                main.post { block(svc) }
            }
        }
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { waitFor(appContext, timeoutMs, deliver) }
            return
        }
        waitFor(appContext, timeoutMs, deliver)
    }

    private fun waitFor(
        context: Context,
        timeoutMs: Long,
        deliver: (PlaybackService?) -> Unit,
    ) {
        ensure(context)
        val ready = service
        if (ready != null) {
            deliver(ready)
            return
        }
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        val poller = object : Runnable {
            override fun run() {
                val svc = service
                if (svc != null) {
                    deliver(svc)
                } else if (SystemClock.elapsedRealtime() < deadline) {
                    main.postDelayed(this, 50L)
                } else {
                    deliver(null)
                }
            }
        }
        main.postDelayed(poller, 25L)
    }
}
