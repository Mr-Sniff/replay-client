package dev.replay.player

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.cast.CastPlayer
import androidx.media3.cast.RemoteCastPlayer
import androidx.media3.cast.SessionAvailabilityListener
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.android.gms.cast.framework.CastContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.math.pow

/**
 * The native player. Owns one ExoPlayer plus a MediaSession, which gives the notification,
 * lock screen, Bluetooth/headset buttons and audio focus. All queue operations, tracking and
 * downloads keep running when the WebView is gone.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService() {

    companion object {
        @Volatile
        var instance: PlaybackService? = null
            private set

        /** 'levels' is polled at ~30 Hz while an audio-reactive screen is open. */
        private const val LEVELS_INTERVAL_MS = 33L

        /** Sleep timer fades the volume out over its final seconds. */
        private const val SLEEP_FADE_MS = 10_000L
        /** Prepare the crossfade tail this long before the fade starts, so it is buffered. */
        private const val TAIL_PREPARE_MS = 6_000L
        /** How long the fade may wait for a slow tail before falling back to a normal transition. */
        private const val TAIL_MAX_WAIT_MS = 2_000L

        /**
         * When the tap starts mid-stream the frames it sees now will reach the speaker a sink
         * buffer later; this delay lines the first emitted frame up with what is heard.
         */
        private const val LEVELS_START_LATENCY_MS = 200L
    }

    private lateinit var player: ExoPlayer
    private lateinit var session: MediaSession
    private lateinit var db: Db
    private lateinit var tracker: PlayTracker
    private lateinit var scrobbler: Scrobbler

    /* Casting: the CastPlayer and/or a DLNA player take over while a renderer is active. */
    private var castPlayer: CastPlayer? = null
    private var castSessionActive = false
    private var dlnaPlayer: DlnaPlayer? = null
    private var castRelay: CastRelay? = null
    private var castTargetName: String? = null
    private var castTargetType: String? = null
    private var castVolume = 100
    private var startingDlna = false
    private var boundPlayer: Player? = null
    private lateinit var castDiscovery: CastDiscovery
    private var pendingCastName: String? = null
    private var castTimeout: Runnable? = null

    /**
     * Immutable snapshot the relay's HTTP threads resolve track ids against. Player objects must
     * only be touched on the main looper, so the snapshot is rebuilt there.
     */
    @Volatile
    private var relayTracks: Map<String, TrackItem> = emptyMap()

    /** Same snapshot for the Cast converter, which rebuilds original items after a session. */
    @Volatile
    private var localMediaById: Map<String, MediaItem> = emptyMap()

    /**
     * The Player every command and read goes through: the active cast/DLNA player while casting,
     * otherwise the local ExoPlayer. MediaSession and PlayTracker follow this same player.
     */
    private val mainPlayer: Player
        get() = dlnaPlayer ?: if (castSessionActive) (castPlayer ?: player) else player

    /* Audio-reactive levels: the tee lives in the audio sink, the ring hands frames to the UI. */
    private val levelRing = LevelRing()
    private val levelTap = LevelTap(levelRing)
    private val levelsScratch = LevelFrame()
    private var levelsEnabled = false
    private var levelsPolling = false
    private var visualizerRequested = false
    private var levelsEpoch = -1
    private var levelsBaseFrames = 0L
    private var levelsBasePositionMs = 0L
    private var levelsLastStamp = Long.MIN_VALUE

    @Volatile
    private var config = PlayerConfig()
    private var lastError: String? = null
    private var lastTrack: TrackItem? = null

    /* Saved-session restore: tracks are kept so configure() can refresh their URLs. */
    private var sessionRestored = false
    private var sessionTracks: List<TrackItem> = emptyList()
    private var restoringSession = false
    private var saveScheduled = false
    private var saveTick = 0
    private val saveRunnable = Runnable {
        saveScheduled = false
        saveSession()
    }

    private val main = Handler(Looper.getMainLooper())

    /** Set while replace-the-queue commands are running, so their transitions are not tracked. */
    private var suppressTransition = false
    private var suppressAutoRecord = false
    private var ignoreNextSeek = false
    private var pendingStartReason: ReasonStart? = null
    private var pendingEndReason: ReasonEnd? = null
    private var lastMediaIndex = -1

    /* Playback speed and ReplayGain share the main player's volume. */
    private val audioAttributes = AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
        .build()
    private var baseVolume = 1f

    /* Crossfade: a second lightweight ExoPlayer plays the outgoing tail. */
    private var tailPlayer: ExoPlayer? = null
    private var crossfading = false
    private var crossfadeStartedRt = 0L
    private var crossfadeDurationMs = 0L
    private var crossfadeTailVolume = 1f
    /** The tail is prepared (buffered, paused, muted) ahead of the fade for this media index. */
    private var tailForIndex = -1
    /** The tail was told to play; the handoff waits until it really is playing. */
    private var tailStarting = false
    private var tailNextIndex = -1
    private var tailRemainingWallMs = 0L
    private var tailStartRt = 0L

    /* Sleep timer. Timers use elapsedRealtime; endsAtMs reported to the UI is wall-clock. */
    private var sleepEndRt = 0L
    private var sleepEndsAtMs: Long? = null
    private var sleepFinishSong = false
    private var sleepWaitingForSongEnd = false
    private var sleepRunnable: Runnable? = null
    private var sleepFadeStartRunnable: Runnable? = null
    private var sleepFading = false
    private var sleepFadeStartedRt = 0L
    private var sleepFadeDurationMs = SLEEP_FADE_MS

    private val networkListener: (NetworkState) -> Unit = { state ->
        if (state.online) {
            scrobbler.retryPending()
            EventUploader.requestSync(force = true)
        }
        emitState()
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        EnergyStats.init(this)
        AudioOutputTracker.init(this)
        EventUploader.init(this)

        NetworkMonitor.init(this)
        db = Db.get(this)
        config = ConfigStore.loadConfig(this)
        Downloads.get(this).init()

        player = ExoPlayer.Builder(this, LevelsRenderersFactory(this, levelTap))
            .setAudioAttributes(
                audioAttributes,
                /* handleAudioFocus= */ true
            )
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        player.repeatMode = Player.REPEAT_MODE_OFF
        applySpeed(config.playbackSpeed)

        scrobbler = Scrobbler(db) { config }
        tracker = PlayTracker(player, db, { config }, scrobbler) { event ->
            event?.let { EventBus.emitPlay(it.toJson()) }
            // A closed record is the trigger for the debounced Replay upload.
            if (event?.endMs != null) EventUploader.scheduleAfterClose()
        }
        scrobbler.onScrobbled = { playId -> tracker.onScrobbled(playId) }

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        session = MediaSession.Builder(this, player)
            .setSessionActivity(sessionActivity)
            .build()
        // Register the session with the service now: without a MediaController connection
        // nothing else would add it, and the notification / foreground service would never
        // appear.
        addSession(session)

        initCasting()

        // Any record left open in a previous process is orphaned: close it at its checkpoint.
        db.closeOpenPlaysOnStartup()

        restoreSession()

        // A Cast session can survive process death; pick it up after the local queue is ready.
        if (castPlayer?.isCastSessionAvailable == true) {
            onCastSessionAvailable()
        }

        SessionSync.init(this, this)
        NetworkMonitor.addListener(networkListener)
        ServiceHub.attach(this)
        startTickers()
        if (NetworkMonitor.online) {
            scrobbler.retryPending()
            EventUploader.requestSync(force = true)
        }
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    /* --------------------------------------------------------------------- */
    /* Casting                                                                */
    /* --------------------------------------------------------------------- */

    private fun initCasting() {
        castDiscovery = CastDiscovery(this) { devices, scanning ->
            emitCastDevices(devices, scanning)
        }
        runCatching {
            val remote = RemoteCastPlayer.Builder(this)
                .setMediaItemConverter(
                    RelayMediaItemConverter(
                        relay = { castRelay },
                        trackOf = { item -> trackOf(item) },
                        originalItemFor = { id -> queueMediaItem(id) },
                    )
                )
                .build()
            val cast = CastPlayer.Builder(this)
                .setLocalPlayer(this.player)
                .setRemotePlayer(remote)
                .setTransferCallback { from, to -> transferCastState(from, to) }
                .build()
            cast.setSessionAvailabilityListener(object : SessionAvailabilityListener {
                override fun onCastSessionAvailable() {
                    this@PlaybackService.onCastSessionAvailable()
                }

                override fun onCastSessionUnavailable() {
                    this@PlaybackService.onCastSessionUnavailable()
                }
            })
            castPlayer = cast
        }.onFailure {
            DiagLog.log("cast unavailable: ${DiagLog.safe(it.message)}")
        }
        bindActivePlayer()
    }

    /**
     * Replaces Media3's default transfer, which copies the whole playlist both ways: when the TV
     * never loaded anything, copying back wiped the phone's queue. The phone's queue is the source
     * of truth; going back only moves to the TV's current song and position.
     */
    private fun transferCastState(from: Player, to: Player) {
        if (to === player) {
            val id = from.currentMediaItem?.mediaId
            val index = id?.let { wanted ->
                (0 until player.mediaItemCount).firstOrNull { player.getMediaItemAt(it).mediaId == wanted }
            }
            if (index != null) {
                val position = from.currentPosition.coerceAtLeast(0L)
                player.seekTo(index, position)
                player.playWhenReady = from.isPlaying
            } else {
                player.playWhenReady = false
            }
            return
        }
        val items = localMediaItems()
        if (items.isEmpty()) return
        val index = player.currentMediaItemIndex.coerceIn(0, items.lastIndex)
        to.setMediaItems(items, index, player.currentPosition.coerceAtLeast(0L))
        to.playWhenReady = player.playWhenReady
    }

    /**
     * The TV's queue is empty until it accepts the load; show the phone's current song meanwhile
     * so Now playing doesn't fall back to "Silence".
     */
    private fun displayItem(): MediaItem? {
        val item = mainPlayer.currentMediaItem
        if (item != null && trackOf(item) != null) return item
        return if (mainPlayer !== player && ::player.isInitialized) player.currentMediaItem else item
    }

    /** Point the tracker and the MediaSession at whatever currently produces sound. */
    private fun bindActivePlayer() {
        val target = mainPlayer
        if (boundPlayer !== target) {
            boundPlayer?.removeListener(playerListener)
            boundPlayer = target
            target.addListener(playerListener)
        }
        tracker.setPlayer(target)
        session.setPlayer(target)
    }

    fun startCastDiscovery() {
        castDiscovery.start()
    }

    fun stopCastDiscovery() {
        castDiscovery.stop()
    }

    fun castTo(deviceId: String) {
        val device = castDiscovery.device(deviceId)
            ?: throw IllegalArgumentException("Couldn't reach that device")
        if (castSessionActive) {
            val old = castPlayer
            val oldIndex = old?.currentMediaItemIndex ?: player.currentMediaItemIndex
            val oldPosition = old?.currentPosition ?: player.currentPosition
            runCatching {
                CastContext.getSharedInstance(this).sessionManager.endCurrentSession(true)
            }
            clearCastState()
            if (player.mediaItemCount > 0) {
                player.seekTo(
                    oldIndex.coerceIn(0, player.mediaItemCount - 1),
                    oldPosition.coerceAtLeast(0L)
                )
            }
        }
        if (dlnaPlayer != null) stopDlnaCast()
        if (device.type == "dlna") startDlna(device) else startChromecast(device)
    }

    fun stopCasting() {
        if (dlnaPlayer != null) {
            stopDlnaCast()
            return
        }
        if (castSessionActive) {
            val manager = runCatching {
                CastContext.getSharedInstance(this).sessionManager
            }.getOrNull()
            if (manager?.currentCastSession != null) {
                runCatching { manager.endCurrentSession(true) }
                // The availability callback is the normal path; this is a fallback.
                main.postDelayed({
                    if (castSessionActive) onCastSessionUnavailable()
                }, 2500L)
                return
            }
        }
        onCastSessionUnavailable()
    }

    fun setCastVolume(percent: Int) {
        if (!castSessionActive && dlnaPlayer == null) return
        val value = percent.coerceIn(0, 100)
        castVolume = value
        runCatching { mainPlayer.setDeviceVolume(value) }
        emitState()
    }

    fun isCastingNow(): Boolean = castSessionActive || dlnaPlayer != null

    /** Hardware volume keys while a renderer is active. */
    fun adjustCastVolume(delta: Int) {
        if (!isCastingNow()) return
        val current = runCatching { mainPlayer.deviceVolume }
            .getOrDefault(castVolume)
            .let { if (it in 0..100) it else castVolume }
        setCastVolume(current + delta)
    }

    private fun startChromecast(device: CastDevice) {
        if (castPlayer == null) throw IllegalStateException("Cast is not available")
        val relay = startRelay(RelayTarget.CAST, device.name)
        castRelay = relay
        castTargetName = device.name
        castTargetType = "chromecast"
        pendingCastName = device.name
        if (!castDiscovery.selectChromecast(device.id)) {
            clearCastState()
            throw IllegalStateException("Couldn't reach ${device.name}")
        }
        scheduleCastTimeout(device.name)
        emitState()
    }

    private fun startDlna(device: CastDevice) {
        startingDlna = true
        try {
            startDlnaSession(device)
        } finally {
            startingDlna = false
        }
    }

    private fun startDlnaSession(device: CastDevice) {
        val dlna = device.dlna ?: throw IllegalArgumentException("Couldn't reach ${device.name}")
        val items = localMediaItems()
        if (items.isEmpty()) throw IllegalStateException("Nothing to play")
        val relay = startRelay(RelayTarget.dlna(dlna.protocolInfo), device.name)
        castRelay = relay
        val index = mainPlayer.currentMediaItemIndex.coerceIn(0, items.lastIndex)
        val position = mainPlayer.currentPosition.coerceAtLeast(0L)
        val wasPlaying = mainPlayer.isPlaying || mainPlayer.playWhenReady
        player.pause()
        val dlnaPlayer = DlnaPlayer(relay, dlna)
        dlnaPlayer.setMediaItems(items, index, position)
        this.dlnaPlayer = dlnaPlayer
        castTargetName = device.name
        castTargetType = "dlna"
        tracker.externalOutput = OutputInfo("cast", device.name)
        bindActivePlayer()
        tracker.refreshOutput()
        setVisualizer(visualizerRequested)
        dlnaPlayer.prepare()
        dlnaPlayer.playWhenReady = wasPlaying
        emitState()
        DiagLog.log("cast to dlna device=${DiagLog.safe(device.name)}")
    }

    private fun stopDlnaCast() {
        val dlna = dlnaPlayer ?: return
        val index = dlna.currentMediaItemIndex
        val position = dlna.currentPosition.coerceAtLeast(0L)
        val wasPlaying = dlna.playWhenReady
        dlnaPlayer = null
        bindActivePlayer()
        runCatching { dlna.stop() }
        runCatching { dlna.release() }
        val count = player.mediaItemCount
        if (count > 0) {
            player.seekTo(index.coerceIn(0, count - 1), position)
            player.prepare()
            player.playWhenReady = wasPlaying
        }
        clearCastState()
        tracker.externalOutput = null
        tracker.refreshOutput()
        setVisualizer(visualizerRequested)
        emitState()
        DiagLog.log("dlna cast stopped")
    }

    private fun onCastSessionAvailable() {
        if (startingDlna || dlnaPlayer != null) {
            // A Cast session started from the system UI while a DLNA renderer is active.
            runCatching {
                CastContext.getSharedInstance(this).sessionManager.endCurrentSession(true)
            }
            return
        }
        cancelCastTimeout()
        var relayStartedLate = false
        if (castRelay == null) {
            val started = runCatching {
                castRelay = startRelay(RelayTarget.CAST, pendingCastName ?: "Cast device")
                true
            }.getOrDefault(false)
            if (!started) {
                runCatching {
                    CastContext.getSharedInstance(this).sessionManager.endCurrentSession(true)
                }
                clearCastState()
                return
            }
            relayStartedLate = true
        }
        castSessionActive = true
        castTargetType = "chromecast"
        updateRelayTracks()
        val manager = runCatching {
            CastContext.getSharedInstance(this).sessionManager
        }.getOrNull()
        val deviceName = runCatching {
            manager?.currentCastSession?.castDevice?.friendlyName
        }.getOrNull()
        castTargetName = deviceName?.takeIf { it.isNotBlank() }
            ?: pendingCastName
            ?: "Cast device"
        bindActivePlayer()
        tracker.externalOutput = OutputInfo("cast", castTargetName)
        tracker.refreshOutput()
        setVisualizer(visualizerRequested)
        val cast = castPlayer
        val items = localMediaItems()
        if (cast != null && items.isNotEmpty() &&
            (relayStartedLate || cast.mediaItemCount != items.size)
        ) {
            val index = cast.currentMediaItemIndex.coerceIn(0, items.lastIndex)
            val position = cast.currentPosition.coerceAtLeast(0L)
            cast.setMediaItems(items, index, position)
            cast.prepare()
            cast.playWhenReady = player.playWhenReady
        }
        pendingCastName = null
        emitState()
        DiagLog.log("cast session started device=${DiagLog.safe(castTargetName)}")
        watchRelayReachable(castRelay, castTargetName ?: "The TV")
    }

    private fun onCastSessionUnavailable() {
        // A stale Cast callback must not tear down an active DLNA session.
        if (dlnaPlayer != null) return
        val wasActive = castSessionActive || castRelay != null
        clearCastState()
        tracker.externalOutput = null
        bindActivePlayer()
        if (player.mediaItemCount > 0 && player.playbackState == Player.STATE_IDLE) player.prepare()
        tracker.refreshOutput()
        setVisualizer(visualizerRequested)
        emitState()
        if (wasActive) DiagLog.log("cast session ended")
    }

    private fun clearCastState() {
        cancelCastTimeout()
        castRelay?.stop()
        castRelay = null
        castSessionActive = false
        castTargetName = null
        castTargetType = null
        pendingCastName = null
    }

    private fun startRelay(target: RelayTarget, name: String): CastRelay {
        updateRelayTracks()
        val relay = CastRelay(this, target) { id -> relayTracks[id] }
        return try {
            relay.start()
            DiagLog.log("cast relay for ${DiagLog.safe(name)}")
            relay
        } catch (e: Exception) {
            relay.stop()
            EventBus.emitToast(
                JSONObject().put("text", e.message ?: "Not on Wi-Fi")
            )
            throw e
        }
    }

    /**
     * If the receiver never fetches anything from the relay, it can't reach this phone (usually a
     * VPN such as a Tailscale exit node or Mullvad blocking the local network). Say so and end the
     * session instead of leaving the TV spinning.
     */
    private fun watchRelayReachable(relay: CastRelay?, name: String) {
        relay ?: return
        main.postDelayed({
            if (castRelay !== relay || !castSessionActive || relay.requestCount > 0) return@postDelayed
            DiagLog.log("cast relay got no requests from ${DiagLog.safe(name)}")
            EventBus.emitToast(
                JSONObject().put(
                    "text",
                    "$name never asked this phone for the music. Check that both are on the " +
                        "same Wi-Fi (not a guest network) and that no VPN blocks the local network."
                )
            )
            stopCasting()
        }, 15_000L)
    }

    private fun scheduleCastTimeout(name: String) {
        cancelCastTimeout()
        val runnable = Runnable {
            if (!castSessionActive) {
                clearCastState()
                EventBus.emitToast(JSONObject().put("text", "Couldn't reach $name"))
                emitState()
            }
        }
        castTimeout = runnable
        main.postDelayed(runnable, 20_000L)
    }

    private fun cancelCastTimeout() {
        castTimeout?.let { main.removeCallbacks(it) }
        castTimeout = null
    }

    private fun emitCastDevices(devices: List<CastDevice>, scanning: Boolean) {
        val array = JSONArray()
        devices.forEach { array.put(it.toJson()) }
        EventBus.emitCastDevices(JSONObject().apply {
            put("devices", array)
            put("scanning", scanning)
        })
    }

    private fun localMediaItems(): List<MediaItem> {
        if (!::player.isInitialized || player.mediaItemCount == 0) return emptyList()
        return (0 until player.mediaItemCount).map { player.getMediaItemAt(it) }
    }

    /** Rebuild the relay's thread-safe track snapshot (main thread only). */
    private fun updateRelayTracks() {
        if (!::player.isInitialized) return
        val tracks = HashMap<String, TrackItem>(player.mediaItemCount + 1)
        val items = HashMap<String, MediaItem>(player.mediaItemCount + 1)
        for (index in 0 until player.mediaItemCount) {
            val item = player.getMediaItemAt(index)
            val track = trackOf(item) ?: continue
            tracks[track.id] = track
            items[track.id] = item
        }
        lastTrack?.let { track -> tracks[track.id] = track }
        relayTracks = tracks
        localMediaById = items
    }

    private fun queueMediaItem(id: String): MediaItem? = localMediaById[id]

    /* --------------------------------------------------------------------- */
    /* Player events                                                          */
    /* --------------------------------------------------------------------- */

    private val playerListener = object : Player.Listener {
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            DiagLog.log(
                "mediaItemTransition index=${mainPlayer.currentMediaItemIndex} " +
                    "reason=${transitionName(reason)} item=${mediaItem?.mediaId ?: "null"}"
            )
            if (mediaItem == null) {
                lastMediaIndex = -1
                return
            }
            if (suppressTransition) {
                suppressTransition = false
                lastMediaIndex = mainPlayer.currentMediaItemIndex
                return
            }

            val track = trackOf(mediaItem)
            if (track == null) return

            // A sleep timer waiting for the song to end only stops because of a user skip or a
            // queue edit: stop now instead of letting the whole next song play.
            if (sleepWaitingForSongEnd) {
                main.post {
                    if (sleepWaitingForSongEnd) {
                        // A user skip while the timer waits for the song end: the play ends
                        // because of the skip, not because of the sleep timer.
                        finishSleepWait(stoppedBySleep = false)
                        pause()
                    }
                }
            }

            // A queue edit / remote skip that only makes an item current while nothing is
            // playing must not open a play record.
            if (pendingStartReason == null && pendingEndReason == null &&
                tracker.current == null && !mainPlayer.isPlaying
            ) {
                lastMediaIndex = mainPlayer.currentMediaItemIndex
                emitQueue()
                return
            }

            val startReason: ReasonStart
            val endReason: ReasonEnd
            if (pendingStartReason != null || pendingEndReason != null) {
                startReason = pendingStartReason ?: ReasonStart.UNKNOWN
                endReason = pendingEndReason ?: ReasonEnd.UNKNOWN
            } else {
                when (reason) {
                    Player.MEDIA_ITEM_TRANSITION_REASON_AUTO,
                    Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> {
                        startReason = ReasonStart.TRACKDONE
                        endReason = ReasonEnd.TRACKDONE
                    }
                    Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> {
                        val backward = isBackward(mainPlayer.currentMediaItemIndex, lastMediaIndex)
                        startReason = if (backward) ReasonStart.BACKBTN else ReasonStart.FWDBTN
                        endReason = if (backward) ReasonEnd.BACKBTN else ReasonEnd.FWDBTN
                    }
                    else -> {
                        startReason = ReasonStart.UNKNOWN
                        endReason = ReasonEnd.UNKNOWN
                    }
                }
            }
            pendingStartReason = null
            pendingEndReason = null
            lastMediaIndex = mainPlayer.currentMediaItemIndex
            lastError = null

            tracker.start(
                track = track,
                startReason = startReason,
                endReason = endReason,
                fromDownload = isDownloaded(mediaItem),
                durationMs = track.durationMs,
                startPositionMs = 0L,
                queuePosition = playOrderPosition(mainPlayer.currentMediaItemIndex),
            )
            lastTrack = track
            // While playing, the local/stream split changes with the item: keep the battery
            // breakdown's playing bucket in step with what is actually coming out of the speaker.
            EnergyStats.setPlaying(mainPlayer.isPlaying, isDownloaded(mediaItem))
            applyReplayGain(track)

            // A repeat / single-item next also reports a SEEK discontinuity; it belongs to
            // the transition we just recorded, not to a user seek inside the new play.
            ignoreNextSeek = true
            main.post { ignoreNextSeek = false }

            emitQueue()
            emitState()
            SessionSync.requestPublish()
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            SessionSync.onActivity(playing = isPlaying)
            EnergyStats.setPlaying(isPlaying, mainPlayer.currentMediaItem?.let { isDownloaded(it) } == true)
            if (isPlaying) {
                val wasRestored = sessionRestored
                sessionRestored = false
                tracker.closeIfPauseExpired()
                ensureRecord(
                    remoteStart = true,
                    startReason = if (wasRestored) ReasonStart.APPLOAD else null,
                )
                tracker.onPlayingStarted()
            } else {
                if (crossfading && (!mainPlayer.playWhenReady || mainPlayer.playbackState == Player.STATE_IDLE)) {
                    cancelCrossfade()
                }
                tracker.setBuffering(false)
                tracker.onPlayingStopped()
                saveSession()
            }
            if (levelsEnabled) {
                if (isPlaying) {
                    // Pause does not move the media clock or the frame stamps, so the existing
                    // mapping is still valid; just resume picking frames.
                    startLevelsPolling()
                } else {
                    stopLevelsPolling(emitZero = true)
                }
            }
            emitState()
            SessionSync.requestPublish()
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (!playWhenReady && sleepWaitingForSongEnd &&
                reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM
            ) {
                finishSleepWait()
            }
            tracker.setBuffering(
                playWhenReady && mainPlayer.playbackState == Player.STATE_BUFFERING
            )
            emitState()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            DiagLog.log(
                "playbackState=${playbackStateName(playbackState)} " +
                    "mediaItemCount=${mainPlayer.mediaItemCount} index=${mainPlayer.currentMediaItemIndex}"
            )
            tracker.setBuffering(
                mainPlayer.playWhenReady && playbackState == Player.STATE_BUFFERING
            )
            when (playbackState) {
                Player.STATE_READY -> lastError = null
                Player.STATE_ENDED -> {
                    if (sleepWaitingForSongEnd) finishSleepWait()
                    tracker.close(ReasonEnd.TRACKDONE)
                }
            }
            emitState()
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            DiagLog.log(
                "positionDiscontinuity reason=${discontinuityName(reason)} " +
                    "old=${oldPosition.mediaItemIndex}@${oldPosition.positionMs} " +
                    "new=${newPosition.mediaItemIndex}@${newPosition.positionMs}"
            )
            // A seek or auto transition moves the media clock: re-anchor the level timestamps so
            // the ring does not keep matching frames from the old position.
            if (levelsEnabled) {
                rebaseLevels(extraDelayMs = LEVELS_START_LATENCY_MS)
            }
            if (reason != Player.DISCONTINUITY_REASON_SEEK) return
            if (ignoreNextSeek) {
                ignoreNextSeek = false
                return
            }
            if (oldPosition.mediaItemIndex != newPosition.mediaItemIndex) return
            tracker.onSeek(oldPosition.positionMs, newPosition.positionMs)
            scheduleSessionSave()
            emitState()
            SessionSync.requestPublish()
        }

        override fun onTimelineChanged(timeline: Timeline, reason: Int) {
            emitQueue()
            emitState()
        }

        override fun onRepeatModeChanged(repeatMode: Int) {
            scheduleSessionSave()
            emitState()
            SessionSync.requestPublish()
        }

        override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) {
            scheduleSessionSave()
            emitQueue()
            emitState()
        }

        override fun onPlayerError(error: PlaybackException) {
            lastError = error.message ?: "Playback error"
            DiagLog.log(
                "playerError code=${PlaybackException.getErrorCodeName(error.errorCode)} " +
                    "message=${DiagLog.stripUrl(error.message ?: "")} " +
                    "cause=${error.cause?.let { DiagLog.throwable(it) } ?: "none"}"
            )
            emitState()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Commands used by the plugin                                            */
    /* --------------------------------------------------------------------- */

    fun updateConfig(newConfig: PlayerConfig) {
        config = newConfig
        applySpeed(newConfig.playbackSpeed)
        refreshRestoredUrls()
        applyReplayGain(lastTrack ?: currentTrack())
        if (isCasting()) updateRelayTracks()
        emitState()
        SessionSync.requestPublish()
    }

    @OptIn(UnstableApi::class)
    fun setQueue(
        items: List<TrackItem>,
        startIndex: Int,
        startPositionMs: Long,
        shuffle: Boolean?,
        reason: ReasonStart,
        context: PlayContext? = null,
    ) {
        pendingStartReason = null
        pendingEndReason = null
        ignoreNextSeek = true
        suppressAutoRecord = true
        lastError = null
        sessionRestored = false
        sessionTracks = emptyList()
        cancelCrossfade()
        val tracks = stampContext(items, context)
        try {
            tracker.close(ReasonEnd.FWDBTN)
            if (tracks.isEmpty()) {
                val target = mainPlayer
                player.stop()
                player.clearMediaItems()
                if (target !== player) {
                    target.stop()
                    target.clearMediaItems()
                }
                lastTrack = null
                lastMediaIndex = -1
                PlaybackSessionStore.clear(this, sync = true)
            } else {
                val mediaItems = tracks.map { buildMediaItem(it) }
                val index = startIndex.coerceIn(0, mediaItems.lastIndex)
                suppressTransition = true
                val target = mainPlayer
                if (shuffle != null) player.shuffleModeEnabled = shuffle
                player.setMediaItems(mediaItems, index, startPositionMs.coerceAtLeast(0L))
                if (shuffle == true && mediaItems.size > 1) {
                    // ExoPlayer's default shuffle order puts the chosen start item somewhere in the
                    // middle, so with repeat off the tracks before it never play. Put the tapped
                    // track first and shuffle the rest, matching the web fallback and expectations.
                    val rest = (0 until mediaItems.size).filter { it != index }.shuffled()
                    val order = (listOf(index) + rest).toIntArray()
                    player.setShuffleOrder(
                        androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                            order,
                            System.nanoTime()
                        )
                    )
                }
                if (target !== player) {
                    target.setMediaItems(
                        mediaItems, index, startPositionMs.coerceAtLeast(0L)
                    )
                }
                tracker.start(
                    track = tracks[index],
                    startReason = reason,
                    endReason = null,
                    fromDownload = isDownloaded(mediaItems[index]),
                    durationMs = tracks[index].durationMs,
                    startPositionMs = startPositionMs,
                    queuePosition = playOrderPosition(index),
                )
                lastTrack = tracks[index]
                lastMediaIndex = index
                applyReplayGain(tracks[index])
                target.prepare()
                target.playWhenReady = true
            }
        } catch (e: Exception) {
            lastError = e.message ?: "Could not start playback"
        } finally {
            suppressTransition = false
            suppressAutoRecord = false
            ignoreNextSeek = false
            main.post { ignoreNextSeek = false }
        }
        emitQueue()
        emitState()
    }

    fun play() {
        cancelCrossfade()
        if (mainPlayer.mediaItemCount == 0) return
        if (mainPlayer.playbackState == Player.STATE_ENDED) {
            pendingStartReason = ReasonStart.UNKNOWN
            mainPlayer.seekTo(0, 0L)
        }
        if (mainPlayer.playbackState == Player.STATE_IDLE) mainPlayer.prepare()
        // A queue restored from the saved session has no play record yet: pressing play
        // continues that session rather than starting a new one out of nowhere.
        val startReason = if (sessionRestored && tracker.current == null) {
            ReasonStart.APPLOAD
        } else {
            null
        }
        ensureRecord(remoteStart = false, startReason = startReason)
        mainPlayer.playWhenReady = true
        lastError = null
        scheduleSessionSave()
        emitState()
    }

    fun pause() {
        cancelCrossfade()
        mainPlayer.pause()
        saveSession()
        emitState()
    }

    fun toggle() {
        if (mainPlayer.playWhenReady) pause() else play()
    }

    /** Execute a one-shot command received over the long-poll (same paths as the UI). */
    fun handleRemoteCommand(command: JSONObject) {
        when (command.optString("type", "")) {
            "play" -> play()
            "pause" -> pause()
            "toggle" -> toggle()
            "next" -> next()
            "previous" -> previous(false)
            "seek" -> seekTo(command.optLong("positionMs", 0L))
            "takeover" -> {
                // A takeover is recorded as a normal pause, not a special reason.
                pause()
                val name = command.optString("byDeviceName", "").ifBlank { "another device" }
                EventBus.emitToast(JSONObject().put("text", "Continued on $name"))
            }
        }
    }

    /** Copy another device's session here: same queue/index/position, then play as 'remote'. */
    fun takeover(session: JSONObject) {
        val array = session.optJSONArray("queue") ?: JSONArray()
        val items = ArrayList<TrackItem>()
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            val item = TrackItem.fromJson(obj)
            if (item.id.isNotBlank() && item.streamUrl.isNotBlank()) items.add(item)
        }
        if (items.isEmpty()) throw IllegalArgumentException("That session has no queue to continue")
        val index = session.optInt("index", 0).coerceIn(0, items.lastIndex)
        var position = session.optLong("positionMs", 0L).coerceAtLeast(0L)
        val duration = session.optJSONObject("current")?.optLong("durationMs", 0L) ?: 0L
        if (duration > 0L) position = position.coerceAtMost(duration)
        setQueue(
            items = items,
            startIndex = index,
            startPositionMs = position,
            shuffle = session.optBoolean("shuffle", false),
            reason = ReasonStart.REMOTE,
            context = PlayContext.fromJson(session.optJSONObject("context")),
        )
        setRepeat(session.optString("repeat", "off"))
        val speed = session.optDouble("speed", 1.0)
        if (!speed.isNaN()) setSpeed(speed.toFloat())
    }

    fun next() {
        DiagLog.log(
            "next() count=${mainPlayer.mediaItemCount} index=${mainPlayer.currentMediaItemIndex} " +
                "hasNext=${mainPlayer.hasNextMediaItem()} playing=${mainPlayer.isPlaying} " +
                "shuffle=${mainPlayer.shuffleModeEnabled} repeat=${repeatName(mainPlayer.repeatMode)}"
        )
        cancelCrossfade()
        if (mainPlayer.mediaItemCount == 0) return
        // Walk the play order ourselves. seekToNextMediaItem() returns the same item when
        // repeat is ONE, so a manual "next" looked like it did nothing on a phone.
        val order = playOrderIndices()
        val position = order.indexOf(mainPlayer.currentMediaItemIndex)
        val nextPosition = when {
            position < 0 -> -1
            position + 1 < order.size -> position + 1
            mainPlayer.repeatMode == Player.REPEAT_MODE_ALL -> 0
            else -> -1
        }
        if (nextPosition < 0) {
            DiagLog.log("next() ignored: end of queue")
            return
        }
        pendingEndReason = ReasonEnd.FWDBTN
        pendingStartReason = ReasonStart.FWDBTN
        if (position < 0) mainPlayer.seekToNextMediaItem() else mainPlayer.seekTo(order[nextPosition], 0L)
        if (pendingStartReason != null) {
            // No transition happened (single item wrapping to itself).
            pendingStartReason = null
            pendingEndReason = null
        }
        emitState()
    }

    /** [force]: always go to the previous track (mini-bar swipe), never restart the current one. */
    fun previous(force: Boolean = false) {
        DiagLog.log(
            "previous() count=${mainPlayer.mediaItemCount} index=${mainPlayer.currentMediaItemIndex} " +
                "position=${mainPlayer.currentPosition} hasNext=${mainPlayer.hasNextMediaItem()} " +
                "hasPrevious=${mainPlayer.hasPreviousMediaItem()} shuffle=${mainPlayer.shuffleModeEnabled}"
        )
        cancelCrossfade()
        if (mainPlayer.mediaItemCount == 0) return
        if (!force && mainPlayer.currentPosition > 3000L) {
            // Restarting the song is a seek, not a new play record.
            mainPlayer.seekTo(0L)
            emitState()
            return
        }
        // As with next(), don't let repeat ONE turn "previous" into "restart this song".
        val order = playOrderIndices()
        val position = order.indexOf(mainPlayer.currentMediaItemIndex)
        val previousPosition = when {
            position > 0 -> position - 1
            position == 0 && mainPlayer.repeatMode == Player.REPEAT_MODE_ALL -> order.lastIndex
            else -> -1
        }
        if (previousPosition < 0) {
            pendingStartReason = null
            pendingEndReason = null
            mainPlayer.seekTo(0L)
            emitState()
            return
        }
        pendingEndReason = ReasonEnd.BACKBTN
        pendingStartReason = ReasonStart.BACKBTN
        mainPlayer.seekTo(order[previousPosition], 0L)
        if (pendingStartReason != null) {
            pendingStartReason = null
            pendingEndReason = null
        }
        emitState()
    }

    fun seekTo(positionMs: Long) {
        DiagLog.log(
            "seekTo($positionMs) count=${mainPlayer.mediaItemCount} " +
                "index=${mainPlayer.currentMediaItemIndex} hasNext=${mainPlayer.hasNextMediaItem()} " +
                "duration=${mainPlayer.duration}"
        )
        cancelCrossfade()
        mainPlayer.seekTo(positionMs.coerceAtLeast(0L))
        emitState()
    }

    fun skipTo(index: Int) {
        DiagLog.log(
            "skipTo($index) count=${mainPlayer.mediaItemCount} " +
                "mediaIndex=${mainPlayer.currentMediaItemIndex} shuffle=${mainPlayer.shuffleModeEnabled}"
        )
        cancelCrossfade()
        val order = playOrderIndices()
        if (index !in order.indices) return
        val mediaIndex = order[index]
        if (mediaIndex == mainPlayer.currentMediaItemIndex) {
            mainPlayer.seekTo(0L)
            if (mainPlayer.playbackState == Player.STATE_IDLE) mainPlayer.prepare()
            mainPlayer.playWhenReady = true
            emitState()
            return
        }
        pendingEndReason = ReasonEnd.FWDBTN
        pendingStartReason = ReasonStart.CLICKROW
        mainPlayer.seekTo(mediaIndex, 0L)
        if (pendingStartReason != null) {
            pendingStartReason = null
            pendingEndReason = null
        }
        if (mainPlayer.playbackState == Player.STATE_IDLE) mainPlayer.prepare()
        mainPlayer.playWhenReady = true
        emitState()
    }

    @OptIn(UnstableApi::class)
    fun addNext(items: List<TrackItem>, context: PlayContext? = null) {
        if (items.isEmpty()) return
        sessionRestored = false
        syncLocalCursor()
        val tracks = stampContext(items, context)
        val mediaItems = tracks.map { buildMediaItem(it) }
        val count = player.mediaItemCount
        val shuffled = player.shuffleModeEnabled
        val oldOrder = playOrderIndices().toList()
        val index = if (count == 0) {
            0
        } else {
            (player.currentMediaItemIndex + 1).coerceAtMost(count)
        }
        player.addMediaItems(index, mediaItems)
        if (shuffled && count > 0) {
            // Appending to the timeline is not enough with shuffle on: ExoPlayer inserts the new
            // items at random positions in the play order. Put them right after the current item.
            val added = mediaItems.size
            val order = oldOrder.map { if (it >= index) it + added else it }.toMutableList()
            val currentPosition = order.indexOf(player.currentMediaItemIndex)
            val insertAt = if (currentPosition >= 0) currentPosition + 1 else order.size
            order.addAll(insertAt, (index until index + added).toList())
            player.setShuffleOrder(
                androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                    order.toIntArray(),
                    System.nanoTime()
                )
            )
        }
        lastMediaIndex = player.currentMediaItemIndex
        mirrorQueueToActive()
        emitQueue()
        emitState()
    }

    @OptIn(UnstableApi::class)
    fun addToQueue(items: List<TrackItem>, context: PlayContext? = null) {
        if (items.isEmpty()) return
        sessionRestored = false
        syncLocalCursor()
        val tracks = stampContext(items, context)
        val count = player.mediaItemCount
        val shuffled = player.shuffleModeEnabled
        val oldOrder = playOrderIndices().toList()
        player.addMediaItems(tracks.map { buildMediaItem(it) })
        if (shuffled && count > 0) {
            // Match the web fallback: appended tracks join the end of the play order.
            val order = oldOrder + (count until count + items.size)
            player.setShuffleOrder(
                androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                    order.toIntArray(),
                    System.nanoTime()
                )
            )
        }
        lastMediaIndex = player.currentMediaItemIndex
        mirrorQueueToActive()
        emitQueue()
        emitState()
    }

    fun removeAt(index: Int) {
        cancelCrossfade()
        syncLocalCursor()
        val order = playOrderIndices()
        if (index !in order.indices) return
        sessionRestored = false
        val mediaIndex = order[index]
        val wasCurrent = mediaIndex == player.currentMediaItemIndex
        if (wasCurrent) {
            pendingEndReason = ReasonEnd.UNKNOWN
            pendingStartReason = ReasonStart.UNKNOWN
        }
        player.removeMediaItem(mediaIndex)
        if (wasCurrent && player.mediaItemCount == 0) {
            tracker.close(ReasonEnd.UNKNOWN)
        }
        lastMediaIndex = player.currentMediaItemIndex
        mirrorQueueToActive()
        emitQueue()
        emitState()
    }

    @OptIn(UnstableApi::class)
    fun move(from: Int, to: Int) {
        syncLocalCursor()
        val order = playOrderIndices()
        if (from !in order.indices || to !in order.indices || from == to) return
        sessionRestored = false
        if (player.shuffleModeEnabled) {
            // The UI moves rows in play order. Moving timeline items would leave the shuffle order
            // untouched, so rebuild the shuffle order exactly as the user sees it.
            val next = order.toMutableList()
            val item = next.removeAt(from)
            next.add(to, item)
            player.setShuffleOrder(
                androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                    next.toIntArray(),
                    System.nanoTime()
                )
            )
        } else {
            player.moveMediaItem(order[from], order[to])
        }
        lastMediaIndex = player.currentMediaItemIndex
        mirrorQueueToActive()
        emitQueue()
        emitState()
    }

    fun clearQueue() {
        pendingStartReason = null
        pendingEndReason = null
        suppressTransition = true
        sessionRestored = false
        sessionTracks = emptyList()
        cancelCrossfade()
        main.removeCallbacks(saveRunnable)
        saveScheduled = false
        try {
            tracker.close(ReasonEnd.ENDPLAY)
            val target = mainPlayer
            player.stop()
            player.clearMediaItems()
            if (target !== player) {
                target.stop()
                target.clearMediaItems()
            }
            lastTrack = null
            lastMediaIndex = -1
        } finally {
            suppressTransition = false
        }
        PlaybackSessionStore.clear(this, sync = true)
        emitQueue()
        emitState()
    }

    fun setShuffle(enabled: Boolean) {
        player.shuffleModeEnabled = enabled
        emitQueue()
        emitState()
    }

    fun setRepeat(mode: String) {
        val value = when (mode.lowercase()) {
            "one" -> Player.REPEAT_MODE_ONE
            "all" -> Player.REPEAT_MODE_ALL
            else -> Player.REPEAT_MODE_OFF
        }
        player.repeatMode = value
        val target = mainPlayer
        if (target !== player) target.repeatMode = value
        emitState()
    }

    /** Playback rate, pitch untouched (PlaybackParameters(speed, 1f)). */
    fun setSpeed(speed: Float) {
        applySpeed(speed.toDouble())
        emitState()
        SessionSync.requestPublish()
    }

    /** True while the sound leaves through a Cast/DLNA renderer. */
    private fun isCasting(): Boolean = castSessionActive || dlnaPlayer != null

    /** Keep the paused local ExoPlayer's cursor in step with the cast player. */
    private fun syncLocalCursor() {
        val target = mainPlayer
        if (target === player) return
        val index = target.currentMediaItemIndex
        if (index in 0 until player.mediaItemCount) {
            player.seekTo(index, target.currentPosition.coerceAtLeast(0L))
        }
    }

    /** Queue edits are made on the local ExoPlayer; push the result to an active renderer. */
    private fun mirrorQueueToActive() {
        val target = mainPlayer
        if (target === player) return
        val items = localMediaItems()
        if (items.isEmpty()) {
            target.clearMediaItems()
            return
        }
        val index = player.currentMediaItemIndex.coerceIn(0, items.lastIndex)
        val position = target.currentPosition.coerceAtLeast(0L)
        val wasPlaying = target.playWhenReady
        target.setMediaItems(items, index, position)
        target.prepare()
        target.playWhenReady = wasPlaying
    }

    private fun applySpeed(speed: Double) {
        if (!::player.isInitialized) return
        val clamped = speed.coerceIn(0.5, 2.0).toFloat()
        val parameters = PlaybackParameters(clamped, 1f)
        player.playbackParameters = parameters
        val target = mainPlayer
        if (target is CastPlayer) target.playbackParameters = parameters
    }

    /* --------------------------------------------------------------------- */
    /* Sleep timer                                                            */
    /* --------------------------------------------------------------------- */

    /**
     * Native sleep timer. minutes 0 = off. finishSong pauses at the end of the current media item
     * instead of right away. Not persisted across process death.
     */
    fun setSleepTimer(minutes: Int, finishSong: Boolean) {
        clearSleepTimer(true)
        if (minutes <= 0) {
            emitState()
            return
        }
        val mins = minutes.coerceIn(1, 180)
        sleepFinishSong = finishSong
        sleepEndRt = SystemClock.elapsedRealtime() + mins * 60_000L
        sleepEndsAtMs = System.currentTimeMillis() + mins * 60_000L
        scheduleSleepTimer(sleepEndRt - SystemClock.elapsedRealtime())
        emitState()
    }

    fun extendSleepTimer(minutes: Int) {
        val extra = minutes.coerceIn(1, 180)
        if (sleepWaitingForSongEnd) {
            // Extending a timer that is already waiting goes back to a normal countdown.
            sleepWaitingForSongEnd = false
            sleepFinishSong = false
            player.pauseAtEndOfMediaItems = false
            sleepEndRt = SystemClock.elapsedRealtime() + extra * 60_000L
            sleepEndsAtMs = System.currentTimeMillis() + extra * 60_000L
            scheduleSleepTimer(sleepEndRt - SystemClock.elapsedRealtime())
        } else if (sleepEndsAtMs != null && sleepEndRt > 0L) {
            sleepEndRt += extra * 60_000L
            sleepEndsAtMs = sleepEndsAtMs!! + extra * 60_000L
            scheduleSleepTimer(sleepEndRt - SystemClock.elapsedRealtime())
        } else {
            sleepFinishSong = false
            sleepEndRt = SystemClock.elapsedRealtime() + extra * 60_000L
            sleepEndsAtMs = System.currentTimeMillis() + extra * 60_000L
            scheduleSleepTimer(sleepEndRt - SystemClock.elapsedRealtime())
        }
        emitState()
    }

    fun cancelSleepTimer() {
        clearSleepTimer(true)
        emitState()
    }

    private fun scheduleSleepTimer(delayMs: Long) {
        sleepRunnable?.let { main.removeCallbacks(it) }
        sleepRunnable = null
        sleepFadeStartRunnable?.let { main.removeCallbacks(it) }
        sleepFadeStartRunnable = null
        stopSleepFade(true)
        if (!sleepFinishSong) {
            // The fade belongs to the last 10 seconds before the pause.
            val fadeStart = Runnable { startSleepFade(delayMs.coerceAtMost(SLEEP_FADE_MS)) }
            sleepFadeStartRunnable = fadeStart
            main.postDelayed(fadeStart, (delayMs - SLEEP_FADE_MS).coerceAtLeast(0L))
        }
        val expire = Runnable { onSleepExpired() }
        sleepRunnable = expire
        main.postDelayed(expire, delayMs.coerceAtLeast(0L))
    }

    private fun clearSleepTimer(restoreVolume: Boolean) {
        sleepRunnable?.let { main.removeCallbacks(it) }
        sleepRunnable = null
        sleepFadeStartRunnable?.let { main.removeCallbacks(it) }
        sleepFadeStartRunnable = null
        stopSleepFade(restoreVolume)
        sleepEndRt = 0L
        sleepEndsAtMs = null
        sleepFinishSong = false
        sleepWaitingForSongEnd = false
        if (::player.isInitialized) player.pauseAtEndOfMediaItems = false
    }

    private fun startSleepFade(durationMs: Long) {
        if (!mainPlayer.isPlaying) return
        cancelCrossfade()
        sleepFading = true
        sleepFadeStartedRt = SystemClock.elapsedRealtime()
        sleepFadeDurationMs = durationMs.coerceIn(200L, SLEEP_FADE_MS)
        main.removeCallbacks(sleepFadeTicker)
        main.post(sleepFadeTicker)
    }

    private fun stopSleepFade(restoreVolume: Boolean) {
        sleepFading = false
        main.removeCallbacks(sleepFadeTicker)
        if (restoreVolume && ::player.isInitialized) player.volume = baseVolume
    }

    private fun onSleepExpired() {
        sleepRunnable = null
        sleepFadeStartRunnable = null
        val now = SystemClock.elapsedRealtime()
        if (sleepEndRt > now + 250L) {
            // Fired early; keep counting with the monotonic clock.
            scheduleSleepTimer(sleepEndRt - now)
            return
        }
        if (!mainPlayer.isPlaying) {
            stopSleepFade(true)
            sleepEndsAtMs = null
            sleepFinishSong = false
            emitState()
            return
        }
        cancelCrossfade()
        if (sleepFinishSong) {
            stopSleepFade(true)
            sleepEndsAtMs = null
            sleepWaitingForSongEnd = true
            player.pauseAtEndOfMediaItems = true
            emitState()
            return
        }
        sleepEndsAtMs = null
        sleepFinishSong = false
        // A play stopped by the sleep timer ends with "sleeptimer" at the pause moment. A later
        // resume from the notification/lock screen starts a new record as "remote".
        tracker.close(ReasonEnd.SLEEPTIMER)
        tracker.resumeReason = ReasonStart.REMOTE
        // Same path as a user pause: PlayTracker no longer has an open record to record.
        pause()
        stopSleepFade(true)
        emitState()
    }

    private fun finishSleepWait(stoppedBySleep: Boolean = true) {
        if (!sleepWaitingForSongEnd) return
        sleepWaitingForSongEnd = false
        sleepFinishSong = false
        sleepEndsAtMs = null
        player.pauseAtEndOfMediaItems = false
        // The timer stopped playback at the end of the song: that play ends with "sleeptimer".
        if (stoppedBySleep && tracker.current != null) {
            tracker.close(ReasonEnd.SLEEPTIMER)
            tracker.resumeReason = ReasonStart.REMOTE
        }
        stopSleepFade(true)
        emitState()
    }

    /**
     * Turns the PCM tap on/off. Analysis is skipped entirely while off, and no 'levels' events are
     * sent. Switching on while playing starts a fresh epoch and waits out the sink buffer so the
     * visuals line up with the speaker.
     */
    fun setVisualizer(enabled: Boolean) {
        visualizerRequested = enabled
        val effective = enabled && !isCasting()
        if (levelsEnabled == effective) return
        EnergyStats.sampleNow()
        levelsEnabled = effective
        levelTap.setEnabled(effective)
        if (effective) {
            levelsEpoch = levelRing.epoch
            levelsBaseFrames = 0L
            levelsBasePositionMs = positionMs() +
                if (player.isPlaying) LEVELS_START_LATENCY_MS else 0L
            levelsLastStamp = Long.MIN_VALUE
            if (player.isPlaying) {
                startLevelsPolling()
            } else {
                emitZeroLevels()
            }
        } else {
            stopLevelsPolling(emitZero = levelsPolling)
        }
        // Re-baseline so the next elapsed stretch is charged to the new visualizer state.
        EnergyStats.sampleNow()
    }

    /* --------------------------------------------------------------------- */
    /* Reads used by the plugin                                               */
    /* --------------------------------------------------------------------- */

    /** Battery breakdown hooks: cheap volatile reads, no player commands. */
    fun isPlayingNow(): Boolean = ::player.isInitialized && player.isPlaying

    fun isLocalNow(): Boolean =
        ::player.isInitialized && player.currentMediaItem?.let { isDownloaded(it) } == true

    fun visualizerActive(): Boolean = levelsEnabled

    fun visualizerFrames(): Long = levelTap.analysisFrames

    fun stateJson(): JSONObject {
        val item = displayItem()
        val count = if (item != null) maxOf(1, mainPlayer.mediaItemCount) else mainPlayer.mediaItemCount
        val track = item?.let { trackOf(it) }
        val playerDuration = mainPlayer.duration
        val duration = when {
            playerDuration != C.TIME_UNSET && playerDuration > 0 -> playerDuration
            track != null && track.durationMs > 0 -> track.durationMs
            else -> 0L
        }
        return JSONObject().apply {
            put("playing", mainPlayer.isPlaying)
            put("buffering", mainPlayer.playbackState == Player.STATE_BUFFERING)
            put("index", if (count == 0) -1 else playOrderPosition(mainPlayer.currentMediaItemIndex))
            put("current", track?.toJson() ?: JSONObject.NULL)
            put("positionMs", if (count == 0) 0L else mainPlayer.currentPosition.coerceAtLeast(0L))
            put("durationMs", duration)
            put("shuffle", player.shuffleModeEnabled)
            put("repeat", repeatName(player.repeatMode))
            put("fromDownload", item?.let { isDownloaded(it) } ?: false)
            put("speed", mainPlayer.playbackParameters.speed)
            put("sleep", JSONObject().apply {
                put("endsAtMs", sleepEndsAtMs ?: JSONObject.NULL)
                put("finishSong", sleepFinishSong)
                put("waitingForSongEnd", sleepWaitingForSongEnd)
            })
            put("cast", castJson() ?: JSONObject.NULL)
            // DLNA needs no Play Services, so the sheet stays available; Chromecast entries are
            // simply absent when the Cast SDK cannot initialise.
            put("castAvailable", true)
            lastError?.let { put("error", it) }
        }
    }

    /** `cast: {active, deviceName, type, volume}` while a renderer owns playback. */
    private fun castJson(): JSONObject? {
        val active = castSessionActive || dlnaPlayer != null
        if (!active) return null
        val name = castTargetName ?: return null
        val volume = runCatching { mainPlayer.deviceVolume }
            .getOrDefault(castVolume)
            .let { if (it in 0..100) it else castVolume }
        return JSONObject().apply {
            put("active", true)
            put("deviceName", name)
            put("type", castTargetType ?: "chromecast")
            put("volume", volume)
        }
    }

    fun queueJson(): JSONObject {
        val order = playOrderIndices()
        val items = JSONArray()
        for (mediaIndex in order) {
            val item = player.getMediaItemAt(mediaIndex)
            trackOf(item)?.let { items.put(it.toJson()) }
        }
        val current = if (order.isEmpty()) {
            -1
        } else {
            val position = order.indexOf(mainPlayer.currentMediaItemIndex)
            if (position < 0) -1 else position
        }
        return JSONObject().apply {
            put("items", items)
            put("index", current)
        }
    }

    /** Handoff snapshot: what another device needs to continue this queue. */
    fun sessionJson(): JSONObject {
        val track = currentTrack()
        val info = DeviceInfoProvider.get()
        val order = playOrderIndices()
        val queue = JSONArray()
        for (mediaIndex in order) {
            trackOf(player.getMediaItemAt(mediaIndex))?.let { queue.put(sessionTrackJson(it)) }
        }
        return JSONObject().apply {
            put("deviceName", config.effectiveDeviceName)
            put("kind", info?.kind ?: "phone")
            put("playing", mainPlayer.isPlaying)
            put("positionMs", mainPlayer.currentPosition.coerceAtLeast(0L))
            put("positionAt", System.currentTimeMillis())
            put("current", track?.let { sessionTrackJson(it) } ?: JSONObject.NULL)
            put("queue", queue)
            put("index", if (order.isEmpty()) -1 else playOrderPosition(mainPlayer.currentMediaItemIndex))
            put("shuffle", player.shuffleModeEnabled)
            put("repeat", repeatName(player.repeatMode))
            put("speed", mainPlayer.playbackParameters.speed)
            track?.context?.let { put("context", it.toJson()) }
        }
    }

    private fun sessionTrackJson(track: TrackItem): JSONObject = track.toJson().apply {
        put("coverArt", track.albumId ?: track.id)
    }

    fun getPlays(limit: Int, beforeStart: String?, sinceStart: String?): List<PlayEvent> {        val before = parseIsoUtc(beforeStart)
        val since = parseIsoUtc(sinceStart)
        val rows = db.getPlays(limit, before, since).toMutableList()
        val live = tracker.snapshot()
        if (live != null &&
            (before == null || live.startMs < before) &&
            (since == null || live.startMs >= since)
        ) {
            val index = rows.indexOfFirst { it.id == live.id }
            if (index >= 0) rows[index] = live else rows.add(0, live)
        }
        rows.sortByDescending { it.startMs }
        return rows
    }

    fun deletePlay(id: String) {
        if (tracker.current?.id == id) tracker.close(ReasonEnd.UNKNOWN)
        db.deletePlay(id)
    }

    fun clearPlays() {
        if (tracker.current != null) tracker.close(ReasonEnd.UNKNOWN)
        db.clearPlays()
    }

    /* --------------------------------------------------------------------- */
    /* EVENTS.md v2 hooks from the UI                                         */
    /* --------------------------------------------------------------------- */

    fun setLyricsVisible(visible: Boolean) {
        tracker.lyricsVisible = visible
    }

    fun noteRating(songId: String, starred: Boolean?, rating: Int?) {
        tracker.noteRating(songId, starred, rating)
    }

    fun syncStatusJson(): JSONObject = EventUploader.statusJson(this)

    /* --------------------------------------------------------------------- */
    /* Internals                                                              */
    /* --------------------------------------------------------------------- */

    /* --------------------------------------------------------------------- */
    /* Crossfade                                                              */
    /* --------------------------------------------------------------------- */

    private fun nextMediaIndexForCrossfade(): Int {
        if (mainPlayer.mediaItemCount == 0 || mainPlayer.repeatMode == Player.REPEAT_MODE_ONE) return -1
        val order = playOrderIndices()
        val position = order.indexOf(mainPlayer.currentMediaItemIndex)
        if (position < 0) return -1
        if (position + 1 < order.size) return order[position + 1]
        if (mainPlayer.repeatMode == Player.REPEAT_MODE_ALL && order.size > 1) return order[0]
        return -1
    }

    private fun sameAlbum(a: TrackItem?, b: TrackItem?): Boolean {
        if (a == null || b == null) return false
        if (!a.albumId.isNullOrBlank() && !b.albumId.isNullOrBlank()) {
            return a.albumId == b.albumId
        }
        return a.album.isNotBlank() &&
            a.album.equals(b.album, ignoreCase = true) &&
            a.artist.equals(b.artist, ignoreCase = true)
    }

    private fun tickCrossfade() {
        if (isCasting()) {
            if (crossfading || tailPlayer != null) {
                releaseTail()
                crossfading = false
                if (::player.isInitialized) player.volume = baseVolume
            }
            return
        }
        if (crossfading) {
            val elapsed = SystemClock.elapsedRealtime() - crossfadeStartedRt
            val progress = (elapsed.toFloat() / crossfadeDurationMs.toFloat()).coerceIn(0f, 1f)
            if (crossfadeDurationMs > 0L) {
                player.volume = baseVolume * progress
                tailPlayer?.volume = crossfadeTailVolume * (1f - progress)
            }
            if (progress >= 1f) endCrossfade()
            return
        }
        if (sleepWaitingForSongEnd) {
            // Fade the last 10 s of the song the sleep timer is waiting for.
            if (!sleepFading && mainPlayer.isPlaying) {
                val duration = mainPlayer.duration
                if (duration != C.TIME_UNSET && duration > 0L) {
                    val remaining = duration - mainPlayer.currentPosition
                    if (remaining > 0L && remaining <= SLEEP_FADE_MS) {
                        startSleepFade(remaining)
                    }
                }
            }
            return
        }
        val seconds = config.crossfadeSeconds
        // A tail prepared for a song that is no longer current (or with crossfade switched off).
        if (tailPlayer != null && !tailStarting &&
            (seconds <= 0.0 || tailForIndex != mainPlayer.currentMediaItemIndex)
        ) {
            releaseTail()
        }
        if (tailStarting && SystemClock.elapsedRealtime() - tailStartRt > 1_500L) {
            // The tail never started playing: give up, the normal transition takes over.
            releaseTail()
        }
        if (seconds <= 0.0 || !mainPlayer.isPlaying || sleepFading) return
        if (tailStarting) return
        val duration = mainPlayer.duration
        if (duration == C.TIME_UNSET || duration <= 0L) return
        val speed = mainPlayer.playbackParameters.speed.coerceAtLeast(0.5f)
        val remainingMedia = duration - mainPlayer.currentPosition
        val remainingWall = remainingMedia / speed.toDouble()
        val crossMs = seconds * 1000.0
        // Prepare the tail early so it is buffered at the fade point when the fade starts:
        // creating it at that moment meant a short gap while it loaded (the "hitch").
        if (remainingWall > crossMs + TAIL_PREPARE_MS || remainingMedia <= 250L) return

        val nextIndex = nextMediaIndexForCrossfade()
        if (nextIndex < 0) return
        val outgoing = currentTrack()
        val incoming = trackOf(mainPlayer.getMediaItemAt(nextIndex))
        if (config.crossfadeSkipAlbums && sameAlbum(outgoing, incoming)) return

        val index = mainPlayer.currentMediaItemIndex
        if (tailPlayer == null || tailForIndex != index) {
            releaseTail()
            val fadeAt = (duration - (crossMs * speed).toLong()).coerceAtLeast(mainPlayer.currentPosition)
            prepareTail(fadeAt, index)
        }
        if (remainingWall > crossMs) return
        val tail = tailPlayer ?: return
        if (tail.playbackState != Player.STATE_READY) {
            // Not buffered in time: wait a little, then give up and let the normal (gapless)
            // transition happen rather than fading from silence.
            if (remainingWall < crossMs - TAIL_MAX_WAIT_MS) releaseTail()
            return
        }
        // Start the tail muted at the main player's position; hand off once it is really playing.
        tailStarting = true
        tailStartRt = SystemClock.elapsedRealtime()
        tailNextIndex = nextIndex
        tailRemainingWallMs = remainingWall.toLong()
        tail.seekTo(mainPlayer.currentPosition)
        tail.playWhenReady = true
    }

    @OptIn(UnstableApi::class)
    private fun prepareTail(positionMs: Long, index: Int) {
        val uri = mainPlayer.currentMediaItem?.localConfiguration?.uri ?: return
        val tail = try {
            ExoPlayer.Builder(this)
                // The tail must not fight the main player for audio focus.
                .setAudioAttributes(audioAttributes, /* handleAudioFocus= */ false)
                .build()
        } catch (_: Exception) {
            return
        }
        tail.repeatMode = Player.REPEAT_MODE_OFF
        tail.playbackParameters = mainPlayer.playbackParameters
        tail.volume = 0f
        tail.playWhenReady = false
        tail.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying && tailStarting && tailPlayer === tail) {
                    main.post { if (tailStarting && tailPlayer === tail) startCrossfade() }
                }
            }
        })
        tail.setMediaItem(MediaItem.fromUri(uri), positionMs)
        tail.prepare()
        tailPlayer = tail
        tailForIndex = index
    }

    private fun releaseTail() {
        tailPlayer?.let { tail ->
            tailPlayer = null
            tail.release()
        }
        tailForIndex = -1
        tailStarting = false
    }

    /** The tail is playing the outgoing song: switch the main player to the next one and fade. */
    private fun startCrossfade() {
        val tail = tailPlayer ?: return
        tailStarting = false
        val nextIndex = tailNextIndex
        // Time spent waiting for the tail to start already played on the main player.
        val remainingWallMs = tailRemainingWallMs
        if (nextIndex < 0 || nextIndex >= mainPlayer.mediaItemCount) {
            releaseTail()
            return
        }
        val baseVolumeNow = baseVolume
        tail.volume = baseVolumeNow
        crossfadeTailVolume = baseVolumeNow

        // The outgoing play ends because the song finished (the tail plays the rest).
        tracker.noteCrossfade(
            remainingWallMs.coerceAtMost((config.crossfadeSeconds * 1000.0).toLong())
        )
        tracker.creditExtra(remainingWallMs)
        pendingEndReason = ReasonEnd.TRACKDONE
        pendingStartReason = ReasonStart.TRACKDONE
        crossfading = true
        player.volume = 0f
        mainPlayer.seekTo(nextIndex, 0L)
        if (pendingStartReason != null) {
            // No transition happened (the next item was already current).
            pendingStartReason = null
            pendingEndReason = null
            crossfading = false
            player.volume = baseVolumeNow
            releaseTail()
            return
        }
        crossfadeDurationMs = remainingWallMs
            .coerceAtMost((config.crossfadeSeconds * 1000.0).toLong())
            .coerceAtLeast(1L)
        crossfadeStartedRt = SystemClock.elapsedRealtime()
        emitState()
    }

    private fun endCrossfade() {
        releaseTail()
        crossfading = false
        if (::player.isInitialized) player.volume = baseVolume
    }

    private fun cancelCrossfade() {
        if (!crossfading && tailPlayer == null) return
        endCrossfade()
    }

    private val crossfadeTicker = object : Runnable {
        override fun run() {
            try {
                tickCrossfade()
            } catch (_: Throwable) {
                // Never let the crossfade ticker die.
            }
            // Fast only while a fade runs or one may start soon; otherwise a slow idle check.
            val busy = ::player.isInitialized && mainPlayer.isPlaying && !isCasting() &&
                (config.crossfadeSeconds > 0.0 || sleepWaitingForSongEnd)
            main.postDelayed(this, if (crossfading || tailStarting) 50L else if (busy) 250L else 1000L)
        }
    }

    private val sleepFadeTicker = object : Runnable {
        override fun run() {
            if (!sleepFading) return
            val elapsed = SystemClock.elapsedRealtime() - sleepFadeStartedRt
            val progress = (elapsed.toFloat() / sleepFadeDurationMs.toFloat()).coerceIn(0f, 1f)
            player.volume = baseVolume * (1f - progress)
            if (progress < 1f) main.postDelayed(this, 100L)
        }
    }


    /* --------------------------------------------------------------------- */
    /* Session persistence                                                    */
    /* --------------------------------------------------------------------- */

    /**
     * Rebuild the queue saved by a previous process. The player stays paused: Continue in the
     * UI is what actually starts playback (and opens a play record with reasonStart=appload).
     */
    @OptIn(UnstableApi::class)
    private fun restoreSession() {
        val saved = PlaybackSessionStore.load(this) ?: return
        if (saved.items.isEmpty()) {
            PlaybackSessionStore.clear(this)
            return
        }
        restoringSession = true
        try {
            val tracks = saved.items.map { refreshTrackUrls(it) }
            val mediaItems = tracks.map { buildMediaItem(it) }
            if (mediaItems.isEmpty()) return
            val index = saved.index.coerceIn(0, mediaItems.lastIndex)
            player.repeatMode = repeatMode(saved.repeat)
            player.shuffleModeEnabled = saved.shuffle
            player.setMediaItems(mediaItems, index, saved.positionMs.coerceAtLeast(0L))
            if (saved.shuffle && mediaItems.size > 1) {
                player.setShuffleOrder(
                    androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                        saved.order.toIntArray(),
                        System.nanoTime()
                    )
                )
            }
            player.prepare()
            lastTrack = tracks[index]
            lastMediaIndex = index
            applyReplayGain(tracks[index])
            applySpeed(config.playbackSpeed)
            sessionTracks = tracks
            sessionRestored = true
            DiagLog.log(
                "restored session items=${tracks.size} index=$index " +
                    "positionMs=${saved.positionMs} shuffle=${saved.shuffle} repeat=${saved.repeat}"
            )
        } catch (e: Exception) {
            DiagLog.log("restore session failed: ${e.message ?: "unknown"}")
            PlaybackSessionStore.clear(this)
        } finally {
            restoringSession = false
        }
        emitQueue()
        emitState()
    }

    private fun saveSession(sync: Boolean = false) {
        if (!::player.isInitialized || restoringSession) return
        main.removeCallbacks(saveRunnable)
        saveScheduled = false

        val count = player.mediaItemCount
        if (count == 0) {
            PlaybackSessionStore.clear(this, sync)
            return
        }
        val tracks = ArrayList<TrackItem>(count)
        for (i in 0 until count) {
            val track = trackOf(player.getMediaItemAt(i))
            if (track == null) {
                // A missing payload would make the restored queue differ from the real one;
                // don't persist a broken session.
                PlaybackSessionStore.clear(this, sync)
                return
            }
            tracks.add(track)
        }
        val session = PlaybackSession(
            items = tracks,
            order = playOrderIndices().toList(),
            index = mainPlayer.currentMediaItemIndex.coerceIn(0, tracks.lastIndex),
            positionMs = mainPlayer.currentPosition.coerceAtLeast(0L),
            shuffle = player.shuffleModeEnabled,
            repeat = repeatName(player.repeatMode),
        )
        PlaybackSessionStore.save(this, session, sync)
    }

    private fun scheduleSessionSave() {
        if (saveScheduled || restoringSession) return
        saveScheduled = true
        main.postDelayed(saveRunnable, 500L)
    }

    /**
     * The service can be created before configure() reaches it. ConfigStore already has the
     * previous credentials, and this makes a later configure() fix stream/cover URLs of the
     * restored queue without touching the user's position or playing state.
     */
    @OptIn(UnstableApi::class)
    private fun refreshRestoredUrls() {
        if (!sessionRestored || sessionTracks.isEmpty()) return
        if (player.isPlaying) return
        if (player.mediaItemCount != sessionTracks.size) return
        val refreshed = sessionTracks.map { refreshTrackUrls(it) }
        if (refreshed == sessionTracks) return
        val index = player.currentMediaItemIndex
        val position = player.currentPosition.coerceAtLeast(0L)
        for (i in refreshed.indices) {
            player.replaceMediaItem(i, buildMediaItem(refreshed[i]))
        }
        if (index in refreshed.indices) player.seekTo(index, position)
        sessionTracks = refreshed
        lastTrack = refreshed.getOrNull(index)
        applyReplayGain(lastTrack)
        DiagLog.log("refreshed restored session urls items=${refreshed.size}")
    }

    /** Saved track JSON carries the URLs from queue time; rebind them to the current config. */
    private fun refreshTrackUrls(track: TrackItem): TrackItem {
        if (config.server.isBlank() || config.user.isBlank() || config.token.isBlank()) return track
        return track.copy(
            streamUrl = refreshUrl(track.streamUrl),
            coverUrl = track.coverUrl?.let { refreshUrl(it) },
            downloadUrl = track.downloadUrl?.let { refreshUrl(it) },
        )
    }

    private fun refreshUrl(url: String): String {
        if (url.isBlank()) return url
        val uri = Uri.parse(url)
        val scheme = uri.scheme ?: return url
        if (scheme != "http" && scheme != "https") return url
        return try {
            val server = Uri.parse(config.server)
            val builder = Uri.Builder()
                .scheme(server.scheme ?: scheme)
                .encodedAuthority(server.encodedAuthority)
                .encodedPath(uri.encodedPath ?: "")
            val authKeys = setOf("u", "t", "s", "v", "c", "f")
            for (name in uri.queryParameterNames) {
                if (name in authKeys) continue
                uri.getQueryParameters(name).forEach { value ->
                    builder.appendQueryParameter(name, value)
                }
            }
            builder.appendQueryParameter("u", config.user)
            builder.appendQueryParameter("t", config.token)
            builder.appendQueryParameter("s", config.salt)
            builder.appendQueryParameter("v", "1.16.1")
            builder.appendQueryParameter("c", config.client)
            builder.appendQueryParameter("f", "json")
            builder.build().toString()
        } catch (_: Exception) {
            url
        }
    }

    private fun repeatMode(mode: String): Int = when (mode.lowercase()) {
        "one" -> Player.REPEAT_MODE_ONE
        "all" -> Player.REPEAT_MODE_ALL
        else -> Player.REPEAT_MODE_OFF
    }

    private fun ensureRecord(remoteStart: Boolean, startReason: ReasonStart? = null) {
        if (suppressAutoRecord) return
        if (tracker.current != null) return
        val item = mainPlayer.currentMediaItem ?: return
        val track = trackOf(item) ?: return
        val reason = startReason
            ?: tracker.resumeReason
            ?: if (remoteStart) ReasonStart.REMOTE else ReasonStart.UNKNOWN
        tracker.start(
            track = track,
            startReason = reason,
            endReason = null,
            fromDownload = isDownloaded(item),
            durationMs = track.durationMs,
            startPositionMs = mainPlayer.currentPosition.coerceAtLeast(0L),
            queuePosition = playOrderPosition(mainPlayer.currentMediaItemIndex),
        )
        lastTrack = track
    }

    /** What started the queue is stamped on every item so reorders keep it. */
    private fun stampContext(items: List<TrackItem>, context: PlayContext?): List<TrackItem> {
        if (context == null) return items
        return items.map { it.copy(context = context) }
    }

    private fun currentTrack(): TrackItem? = displayItem()?.let { trackOf(it) }

    private fun trackOf(item: MediaItem): TrackItem? =
        item.mediaMetadata.extras?.getString("track")?.let { TrackItem.fromJson(it) }

    private fun isDownloaded(item: MediaItem): Boolean =
        item.mediaMetadata.extras?.getBoolean("fromDownload") == true

    private fun buildMediaItem(track: TrackItem): MediaItem {
        val downloads = Downloads.get(this)
        val localAudio = downloads.localFile(track)
        val localCover = downloads.localCover(track)

        val extras = Bundle().apply {
            putString("track", track.toJson().toString())
            putBoolean("fromDownload", localAudio != null)
        }
        val artworkUri = when {
            localCover != null -> Uri.fromFile(File(localCover))
            !track.coverUrl.isNullOrBlank() -> Uri.parse(track.coverUrl)
            else -> null
        }
        val metadata = MediaMetadata.Builder()
            .setTitle(track.title)
            .setArtist(track.artist)
            .setAlbumTitle(track.album)
            .setArtworkUri(artworkUri)
            .setExtras(extras)
            .build()

        val builder = MediaItem.Builder()
            .setMediaId(track.id)
            .setMediaMetadata(metadata)
        if (localAudio != null) {
            builder.setUri(Uri.fromFile(localAudio))
        } else if (track.streamUrl.isNotBlank()) {
            builder.setUri(Uri.parse(track.streamUrl))
        }
        return builder.build()
    }

    private fun applyReplayGain(track: TrackItem?) {
        if (track == null) {
            baseVolume = 1f
            if (!crossfading && !sleepFading) player.volume = baseVolume
            return
        }
        val gainDb = when (config.replayGain) {
            "track" -> track.replayGainTrack ?: track.replayGainAlbum
            "album" -> track.replayGainAlbum ?: track.replayGainTrack
            else -> null
        }
        baseVolume = if (gainDb == null) {
            1f
        } else {
            val linear = 10.0.pow((gainDb + config.replayGainPreampDb) / 20.0)
            linear.coerceIn(0.0, 1.0).toFloat()
        }
        if (!crossfading && !sleepFading) player.volume = baseVolume
    }

    /** The queue in play order: identity when unshuffled, the ExoPlayer shuffle order otherwise. */
    @OptIn(UnstableApi::class)
    private fun playOrderIndices(): IntArray {
        val count = player.mediaItemCount
        if (count <= 0) return IntArray(0)
        if (count == 1) return intArrayOf(0)
        if (!player.shuffleModeEnabled) return IntArray(count) { it }

        val shuffleOrder = player.getShuffleOrder()
        val seen = BooleanArray(count)
        val result = IntArray(count)
        var index = shuffleOrder.getFirstIndex()
        var written = 0
        while (written < count && index in 0 until count && !seen[index]) {
            seen[index] = true
            result[written++] = index
            index = shuffleOrder.getNextIndex(index)
        }
        if (written < count) {
            for (i in 0 until count) {
                if (!seen[i]) result[written++] = i
            }
        }
        return result
    }

    private fun playOrderPosition(mediaIndex: Int): Int {
        if (mediaIndex < 0 || player.mediaItemCount == 0) return -1
        val order = playOrderIndices()
        val position = order.indexOf(mediaIndex)
        return if (position < 0) -1 else position
    }

    private fun isBackward(newIndex: Int, oldIndex: Int): Boolean {
        if (oldIndex < 0) return false
        val order = playOrderIndices()
        val oldPosition = order.indexOf(oldIndex)
        val newPosition = order.indexOf(newIndex)
        if (oldPosition < 0 || newPosition < 0) return newIndex < oldIndex
        if (order.size > 1 && newPosition == 0 && oldPosition == order.size - 1) return false
        if (order.size > 1 && oldPosition == 0 && newPosition == order.size - 1) return true
        return newPosition < oldPosition
    }

    private fun repeatName(mode: Int): String = when (mode) {
        Player.REPEAT_MODE_ONE -> "one"
        Player.REPEAT_MODE_ALL -> "all"
        else -> "off"
    }

    private fun transitionName(reason: Int): String = when (reason) {
        Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> "repeat"
        Player.MEDIA_ITEM_TRANSITION_REASON_AUTO -> "auto"
        Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> "seek"
        Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED -> "playlist"
        else -> "other($reason)"
    }

    private fun discontinuityName(reason: Int): String = when (reason) {
        Player.DISCONTINUITY_REASON_AUTO_TRANSITION -> "auto"
        Player.DISCONTINUITY_REASON_SEEK -> "seek"
        Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT -> "seek-adjustment"
        Player.DISCONTINUITY_REASON_SKIP -> "skip"
        Player.DISCONTINUITY_REASON_INTERNAL -> "internal"
        else -> "other($reason)"
    }

    private fun playbackStateName(state: Int): String = when (state) {
        Player.STATE_IDLE -> "idle"
        Player.STATE_BUFFERING -> "buffering"
        Player.STATE_READY -> "ready"
        Player.STATE_ENDED -> "ended"
        else -> "other($state)"
    }

    private fun emitState() {
        if (!::player.isInitialized) return
        EventBus.emitState(stateJson())
    }

    private fun emitQueue() {
        if (!::player.isInitialized) return
        if (isCasting()) updateRelayTracks()
        EventBus.emitQueue(queueJson())
        scheduleSessionSave()
        SessionSync.requestPublish()
    }

    private fun positionMs(): Long =
        if (::player.isInitialized) player.currentPosition.coerceAtLeast(0L) else 0L

    /* --------------------------------------------------------------------- */
    /* Audio levels                                                           */
    /* --------------------------------------------------------------------- */

    private fun rebaseLevels(extraDelayMs: Long) {
        levelsEpoch = levelRing.epoch
        levelsBaseFrames = levelTap.framesSinceFlush
        levelsBasePositionMs = positionMs() + extraDelayMs
        levelsLastStamp = Long.MIN_VALUE
    }

    private fun startLevelsPolling() {
        levelsPolling = true
        main.removeCallbacks(levelsTicker)
        main.post(levelsTicker)
    }

    private fun stopLevelsPolling(emitZero: Boolean) {
        levelsPolling = false
        main.removeCallbacks(levelsTicker)
        if (emitZero) emitZeroLevels()
    }

    /**
     * Picks the analysed frame whose input-frame stamp corresponds to the position currently being
     * heard. Frames are produced ahead of the speaker, so matching instead of "take the newest"
     * keeps the visuals in time. Frames the tap has not reached yet simply wait for the next tick.
     */
    private fun emitLevelsFrame() {
        val sampleRate = levelTap.sampleRate
        if (sampleRate <= 0) return
        val position = positionMs()
        val epoch = levelRing.epoch
        if (epoch != levelsEpoch) {
            // The sink was flushed/seeked: frame zero belongs to the new stream position.
            levelsEpoch = epoch
            levelsBaseFrames = 0L
            levelsBasePositionMs = position
            levelsLastStamp = Long.MIN_VALUE
        }
        val frames = levelTap.framesSinceFlush
        if (levelsBaseFrames > frames) levelsBaseFrames = frames
        val target = levelsBaseFrames +
            (position - levelsBasePositionMs) * sampleRate / 1000L
        if (target < 0L) return
        if (!levelRing.read(target, levelsScratch)) return
        if (levelsScratch.stampFrames == levelsLastStamp) return
        levelsLastStamp = levelsScratch.stampFrames
        EventBus.emitLevels(levelsJson(levelsScratch))
    }

    private fun emitZeroLevels() {
        EventBus.emitLevels(JSONObject().apply {
            put("rms", 0f)
            put("peak", 0f)
            put("bands", JSONArray().apply { repeat(LevelAnalyzer.BAND_COUNT) { put(0f) } })
            put("beat", false)
            put("vocal", 0f)
        })
    }

    private fun levelsJson(frame: LevelFrame): JSONObject {
        val bands = JSONArray()
        for (band in frame.bands) bands.put(round3(band))
        return JSONObject().apply {
            put("rms", round3(frame.rms))
            put("peak", round3(frame.peak))
            put("bands", bands)
            put("beat", frame.beat)
            put("vocal", round3(frame.vocal))
        }
    }

    private fun round3(value: Float): Float =
        Math.round(value.coerceIn(0f, 1f) * 1000f) / 1000f

    /* --------------------------------------------------------------------- */
    /* Levels ticker                                                          */
    /* --------------------------------------------------------------------- */

    private val levelsTicker = object : Runnable {
        override fun run() {
            if (!levelsEnabled || !levelsPolling) return
            if (!mainPlayer.isPlaying) {
                stopLevelsPolling(emitZero = true)
                return
            }
            try {
                emitLevelsFrame()
            } catch (_: Throwable) {
                // Never let the levels ticker die.
            }
            main.postDelayed(this, LEVELS_INTERVAL_MS)
        }
    }

    /* --------------------------------------------------------------------- */
    /* Tickers                                                                */
    /* --------------------------------------------------------------------- */

    private val ticker = object : Runnable {
        override fun run() {
            try {
                if (mainPlayer.isPlaying) ensureRecord(remoteStart = false)
                tracker.tick()
                if (mainPlayer.isPlaying) {
                    emitState()
                    saveTick++
                    if (saveTick >= 10) {
                        saveTick = 0
                        saveSession()
                    }
                }
            } catch (_: Throwable) {
                // Never let the ticker die.
            }
            main.postDelayed(this, 1000L)
        }
    }

    private val retryTicker = object : Runnable {
        override fun run() {
            runCatching { scrobbler.retryPending() }
            main.postDelayed(this, 180_000L)
        }
    }

    /** Period Replay upload while the playback service is alive; failures back off inside. */
    private val syncTicker = object : Runnable {
        override fun run() {
            runCatching { EventUploader.requestSync(force = false) }
            main.postDelayed(this, 15 * 60_000L)
        }
    }

    private fun startTickers() {
        main.removeCallbacks(ticker)
        main.removeCallbacks(retryTicker)
        main.removeCallbacks(syncTicker)
        main.removeCallbacks(crossfadeTicker)
        main.postDelayed(ticker, 1000L)
        main.postDelayed(retryTicker, 180_000L)
        main.postDelayed(syncTicker, 15 * 60_000L)
        main.postDelayed(crossfadeTicker, 250L)
    }

    /* --------------------------------------------------------------------- */
    /* Lifecycle                                                              */
    /* --------------------------------------------------------------------- */

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swiping the app away while music plays keeps playing (and tracking). If nothing is
        // playing, Media3 stops the service and onDestroy closes the open play with appclose.
        // Save here too: the process may go away without a guaranteed onDestroy.
        runCatching { saveSession(sync = true) }
        runCatching { EnergyStats.flush() }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        runCatching { saveSession(sync = true) }
        runCatching {
            EnergyStats.setPlaying(false, false)
            EnergyStats.flush()
        }
        main.removeCallbacks(ticker)
        main.removeCallbacks(retryTicker)
        main.removeCallbacks(syncTicker)
        main.removeCallbacks(levelsTicker)
        main.removeCallbacks(crossfadeTicker)
        main.removeCallbacks(sleepFadeTicker)
        main.removeCallbacks(saveRunnable)
        sleepRunnable?.let { main.removeCallbacks(it) }
        sleepFadeStartRunnable?.let { main.removeCallbacks(it) }
        sleepRunnable = null
        sleepFadeStartRunnable = null
        tailPlayer?.let {
            tailPlayer = null
            runCatching { it.release() }
        }
        levelsEnabled = false
        levelsPolling = false
        levelTap.setEnabled(false)
        if (::tracker.isInitialized) tracker.close(ReasonEnd.APPCLOSE)
        SessionSync.stop()
        NetworkMonitor.removeListener(networkListener)
        cancelCastTimeout()
        if (::castDiscovery.isInitialized) runCatching { castDiscovery.shutdown() }
        runCatching {
            CastContext.getSharedInstance(this).sessionManager.endCurrentSession(true)
        }
        castRelay?.stop()
        castRelay = null
        dlnaPlayer?.let { runCatching { it.release() } }
        dlnaPlayer = null
        boundPlayer?.removeListener(playerListener)
        boundPlayer = null
        castPlayer?.let { runCatching { it.release() } }
        castPlayer = null
        if (::session.isInitialized) session.release()
        if (::player.isInitialized) runCatching { player.release() }
        instance = null
        ServiceHub.detach(this)
        super.onDestroy()
    }
}
