package dev.replay.player

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Keeps the process alive while downloads run, so Android does not freeze or throttle the
 * workers in [Downloads] when the app goes to the background. The service polls the download
 * queue once a second, updates its progress notification, and stops itself when the queue drains.
 */
class DownloadService : Service() {

    companion object {
        private const val CHANNEL_ID = "downloads"
        private const val NOTIFICATION_ID = 4211
        private const val REFRESH_MS = 1000L
        private const val ACTION_CANCEL_ALL = "dev.replay.player.downloads.CANCEL_ALL"
        private const val ACTION_START = "dev.replay.player.downloads.START"

        /** Start (or poke) the foreground service. Safe to call from the download workers. */
        fun start(context: Context) {
            val app = context.applicationContext
            try {
                val intent = Intent(app, DownloadService::class.java).setAction(ACTION_START)
                ContextCompat.startForegroundService(app, intent)
            } catch (e: Exception) {
                // Android 12+ forbids starting a foreground service from the background. Downloads
                // still run while the app is open; the platform simply may freeze them later.
                DiagLog.log("download service start blocked: ${DiagLog.safe(e.message)}")
            }
        }
    }

    private var scope: CoroutineScope? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    /** When to stop after the queue drained; a fresh start intent cancels a pending stop. */
    @Volatile
    private var stopAt = Long.MAX_VALUE

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
        startInForeground(buildNotification(null))
        acquireLocks()
        EnergyStats.downloadServiceStarted()
        val job = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        scope = job
        job.launch { poll() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        stopAt = Long.MAX_VALUE
        // Every startForegroundService() must be answered with startForeground(), also when the
        // service is already running, or Android kills the app with an ANR-style crash.
        val status = runCatching { Downloads.get(this).statusSnapshot() }.getOrNull()
        startInForeground(buildNotification(status))
        if (intent?.action == ACTION_CANCEL_ALL) {
            scope?.launch {
                runCatching { Downloads.get(this@DownloadService).cancelAll() }
                    .onFailure { DiagLog.log("cancel all failed: ${DiagLog.safe(it.message)}") }
            }
        }
        // Null intent means the system restarted us after a process kill: poll() re-reads the
        // queue (and Downloads.init re-queues leftovers), then stops again if there is no work.
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15+ limits dataSync foreground services; stop cleanly when the system asks.
        DiagLog.log("download service timeout type=$fgsType")
        stopSelf()
    }

    override fun onTimeout(startId: Int) {
        // Older short-service callback; harmless to cover both.
        DiagLog.log("download service timeout")
        stopSelf()
    }

    override fun onDestroy() {
        scope?.cancel()
        scope = null
        releaseLocks()
        EnergyStats.downloadServiceStopped()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    /* --------------------------------------------------------------------- */
    /* Queue polling and notification                                         */
    /* --------------------------------------------------------------------- */

    private suspend fun poll() {
        while (true) {
            delay(REFRESH_MS)
            val status = try {
                Downloads.get(this).statusSnapshot()
            } catch (e: Exception) {
                DiagLog.log("download status failed: ${DiagLog.safe(e.message)}")
                continue
            }
            if (status.hasWork) {
                stopAt = Long.MAX_VALUE
                updateNotification(status)
                continue
            }
            // Drained: keep the service for a moment so work queued right after this poll still
            // finds it, then stop. A new start intent resets stopAt in onStartCommand.
            val deadline = stopAt
            if (deadline == Long.MAX_VALUE) {
                stopAt = SystemClock.elapsedRealtime() + 1500L
            } else if (SystemClock.elapsedRealtime() >= deadline) {
                stopAt = Long.MAX_VALUE
                stopSelf()
            }
        }
    }

    private fun updateNotification(status: Downloads.StatusSnapshot) {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NOTIFICATION_ID, buildNotification(status))
        } catch (e: Exception) {
            DiagLog.log("download notification failed: ${DiagLog.safe(e.message)}")
        }
    }

    private fun buildNotification(status: Downloads.StatusSnapshot?): Notification {
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_NEW_TASK
        }
        val contentIntent = launch?.let {
            PendingIntent.getActivity(
                this,
                0,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
        val cancelIntent = Intent(this, DownloadService::class.java).setAction(ACTION_CANCEL_ALL)
        val cancelPending = PendingIntent.getService(
            this,
            1,
            cancelIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val text = when {
            status == null -> "Preparing downloads…"
            status.waitingForWifi -> "Waiting for Wi-Fi"
            status.currentTitle != null && status.batchTotal > 0 ->
                "${status.batchDone} of ${status.batchTotal} · ${status.currentTitle}"
            status.currentTitle != null -> status.currentTitle
            status.queued > 0 -> "${status.queued} queued"
            else -> "Finishing…"
        }

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_download)
            .setContentTitle("Downloading music")
            .setContentText(text)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Cancel all", cancelPending)
        contentIntent?.let { builder.setContentIntent(it) }

        if (status != null && status.batchTotal > 0) {
            builder.setProgress(status.batchTotal, status.batchDone, false)
        } else {
            builder.setProgress(0, 0, true)
        }
        return builder.build()
    }

    private fun createChannel() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Downloads",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Music download progress"
            setSound(null, null)
            enableVibration(false)
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun startInForeground(notification: Notification) {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
        } catch (e: Exception) {
            // Missing permission (for example a start attempted from the background) must not
            // crash the process: downloads keep running while the app is open.
            DiagLog.log("download service foreground failed: ${DiagLog.safe(e.message)}")
            stopSelf()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Locks                                                                  */
    /* --------------------------------------------------------------------- */

    @Suppress("DEPRECATION")
    private fun acquireLocks() {
        try {
            val power = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "replay:downloads").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (e: Exception) {
            DiagLog.log("download wake lock failed: ${DiagLog.safe(e.message)}")
        }
        try {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wifi.createWifiLock(mode, "replay:downloads").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (e: Exception) {
            DiagLog.log("download wifi lock failed: ${DiagLog.safe(e.message)}")
        }
    }

    private fun releaseLocks() {
        wakeLock?.let { lock -> runCatching { if (lock.isHeld) lock.release() } }
        wakeLock = null
        wifiLock?.let { lock -> runCatching { if (lock.isHeld) lock.release() } }
        wifiLock = null
    }
}
