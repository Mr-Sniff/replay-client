package dev.replay.player

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

/* ------------------------------------------------------------------------- */
/* Tracking reasons                                                            */
/* ------------------------------------------------------------------------- */

enum class ReasonStart(val wire: String) {
    TRACKDONE("trackdone"),
    FWDBTN("fwdbtn"),
    BACKBTN("backbtn"),
    CLICKROW("clickrow"),
    APPLOAD("appload"),
    REMOTE("remote"),
    UNKNOWN("unknown");

    companion object {
        fun fromWire(value: String?): ReasonStart =
            ReasonStart.entries.firstOrNull { it.wire == value } ?: UNKNOWN
    }
}

enum class ReasonEnd(val wire: String) {
    TRACKDONE("trackdone"),
    FWDBTN("fwdbtn"),
    BACKBTN("backbtn"),
    ENDPLAY("endplay"),
    PAUSE_TIMEOUT("pause-timeout"),
    APPCLOSE("appclose"),
    UNKNOWN("unknown");

    companion object {
        fun fromWire(value: String?): ReasonEnd =
            ReasonEnd.entries.firstOrNull { it.wire == value } ?: UNKNOWN
    }
}

fun isoUtc(epochMs: Long): String = Instant.ofEpochMilli(epochMs).toString()

fun parseIsoUtc(value: String?): Long? =
    value?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }

/* ------------------------------------------------------------------------- */
/* Core models                                                                 */
/* ------------------------------------------------------------------------- */

data class TrackItem(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val albumId: String? = null,
    val artistId: String? = null,
    val durationMs: Long = 0L,
    val coverUrl: String? = null,
    val streamUrl: String = "",
    val downloadUrl: String? = null,
    val suffix: String? = null,
    val replayGainTrack: Double? = null,
    val replayGainAlbum: Double? = null,
    val starred: Boolean? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("title", title)
        put("artist", artist)
        put("album", album)
        put("durationMs", durationMs)
        put("streamUrl", streamUrl)
        if (albumId != null) put("albumId", albumId)
        if (artistId != null) put("artistId", artistId)
        if (coverUrl != null) put("coverUrl", coverUrl)
        if (downloadUrl != null) put("downloadUrl", downloadUrl)
        if (suffix != null) put("suffix", suffix)
        if (replayGainTrack != null) put("replayGainTrack", replayGainTrack)
        if (replayGainAlbum != null) put("replayGainAlbum", replayGainAlbum)
        if (starred != null) put("starred", starred)
    }

    companion object {
        fun fromJson(obj: JSONObject): TrackItem {
            val gainTrack = if (obj.has("replayGainTrack") && !obj.isNull("replayGainTrack")) {
                obj.optDouble("replayGainTrack")
            } else null
            val gainAlbum = if (obj.has("replayGainAlbum") && !obj.isNull("replayGainAlbum")) {
                obj.optDouble("replayGainAlbum")
            } else null
            val starred = if (obj.has("starred") && !obj.isNull("starred")) {
                obj.optBoolean("starred")
            } else null
            return TrackItem(
                id = obj.optString("id", ""),
                title = obj.optString("title", ""),
                artist = obj.optString("artist", ""),
                album = obj.optString("album", ""),
                albumId = obj.optString("albumId", "").takeIf { it.isNotBlank() },
                artistId = obj.optString("artistId", "").takeIf { it.isNotBlank() },
                durationMs = obj.optLong("durationMs", 0L),
                coverUrl = obj.optString("coverUrl", "").takeIf { it.isNotBlank() },
                streamUrl = obj.optString("streamUrl", ""),
                downloadUrl = obj.optString("downloadUrl", "").takeIf { it.isNotBlank() },
                suffix = obj.optString("suffix", "").takeIf { it.isNotBlank() },
                replayGainTrack = gainTrack,
                replayGainAlbum = gainAlbum,
                starred = starred,
            )
        }

        fun fromJson(text: String): TrackItem? =
            runCatching { fromJson(JSONObject(text)) }.getOrNull()
    }
}

data class PlayerConfig(
    val server: String = "",
    val user: String = "",
    val token: String = "",
    val salt: String = "",
    val client: String = "replay-player",
    val deviceName: String? = null,
    val scrobble: Boolean = true,
    val scrobblePercent: Double = 50.0,
    val scrobbleMaxSeconds: Double = 240.0,
    val replayGain: String = "off",
    val replayGainPreampDb: Double = 0.0,
    val playbackSpeed: Double = 1.0,
    val crossfadeSeconds: Double = 0.0,
    val crossfadeSkipAlbums: Boolean = true,
) {
    val effectiveDeviceName: String
        get() = deviceName?.takeIf { it.isNotBlank() } ?: android.os.Build.MODEL

    companion object {
        fun fromJson(obj: JSONObject): PlayerConfig = PlayerConfig(
            server = obj.optString("server", "").trimEnd('/'),
            user = obj.optString("user", ""),
            token = obj.optString("token", ""),
            salt = obj.optString("salt", ""),
            client = obj.optString("client", "replay-player").ifBlank { "replay-player" },
            deviceName = obj.optString("deviceName", "").takeIf { it.isNotBlank() },
            scrobble = obj.optBoolean("scrobble", true),
            scrobblePercent = obj.optDouble("scrobblePercent", 50.0),
            scrobbleMaxSeconds = obj.optDouble("scrobbleMaxSeconds", 240.0),
            replayGain = obj.optString("replayGain", "off"),
            replayGainPreampDb = obj.optDouble("replayGainPreampDb", 0.0),
            playbackSpeed = obj.optDouble("playbackSpeed", 1.0),
            crossfadeSeconds = obj.optDouble("crossfadeSeconds", 0.0),
            crossfadeSkipAlbums = obj.optBoolean("crossfadeSkipAlbums", true),
        )
    }
}

data class DownloadSettings(
    val wifiOnly: Boolean = true,
    val limitBytes: Long = 0L,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("wifiOnly", wifiOnly)
        put("limitBytes", limitBytes)
    }

    companion object {
        fun fromJson(obj: JSONObject): DownloadSettings = DownloadSettings(
            wifiOnly = obj.optBoolean("wifiOnly", true),
            limitBytes = obj.optLong("limitBytes", 0L),
        )
    }
}

data class DownloadGroup(
    val type: String,
    val id: String,
    val name: String,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("type", type)
        put("id", id)
        put("name", name)
    }

    fun sameAs(other: DownloadGroup): Boolean = type == other.type && id == other.id

    companion object {
        fun fromJson(obj: JSONObject?): DownloadGroup? {
            if (obj == null) return null
            val id = obj.optString("id", "")
            if (id.isBlank()) return null
            return DownloadGroup(
                type = obj.optString("type", "track"),
                id = id,
                name = obj.optString("name", ""),
            )
        }
    }
}

object DownloadStatus {
    const val QUEUED = "queued"
    const val DOWNLOADING = "downloading"
    const val DONE = "done"
    const val FAILED = "failed"
}

data class DownloadedTrack(
    val id: String,
    val status: String,
    val bytes: Long,
    val totalBytes: Long,
    val error: String?,
    val item: TrackItem,
    val coverPath: String?,
    val groups: List<DownloadGroup>,
    val addedAtMs: Long,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("status", status)
        put("bytes", bytes)
        put("totalBytes", totalBytes)
        if (error != null) put("error", error)
        put("item", item.toJson())
        if (coverPath != null) put("coverPath", coverPath)
        put("groups", JSONArray().apply { groups.forEach { put(it.toJson()) } })
        put("addedAt", isoUtc(addedAtMs))
    }
}

data class NetworkState(
    val online: Boolean,
    val wifi: Boolean,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("online", online)
        put("wifi", wifi)
    }
}

/* ------------------------------------------------------------------------- */
/* One play record (EVENTS.md v1 + local fields)                               */
/* ------------------------------------------------------------------------- */

data class PlayEvent(
    val id: String,
    val device: String,
    val source: String,
    val player: String,
    val startMs: Long,
    var endMs: Long?,
    var msPlayed: Long,
    val reasonStart: ReasonStart,
    var reasonEnd: ReasonEnd?,
    var seeks: Int,
    var offline: Boolean,
    val shuffle: Boolean,
    val title: String,
    val artist: String,
    val album: String,
    var durationMs: Long,
    val navidromeId: String,
    var localFromDownload: Boolean,
    var localScrobbled: Boolean,
    var localSynced: Boolean,
    var checkpointMs: Long,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("device", device)
        put("source", source)
        put("player", player)
        put("start", isoUtc(startMs))
        put("end", endMs?.let { isoUtc(it) } ?: JSONObject.NULL)
        put("msPlayed", msPlayed)
        put("reasonStart", reasonStart.wire)
        put("reasonEnd", reasonEnd?.wire ?: JSONObject.NULL)
        put("seeks", seeks)
        put("offline", offline)
        put("shuffle", shuffle)
        put("track", JSONObject().apply {
            put("title", title)
            put("artist", artist)
            put("album", album)
            put("durationMs", durationMs)
            put("navidromeId", navidromeId)
        })
        put("localFromDownload", localFromDownload)
        put("localScrobbled", localScrobbled)
        put("localSynced", localSynced)
    }
}

/* ------------------------------------------------------------------------- */
/* Persistent configuration (SharedPreferences, readable from the service)     */
/* ------------------------------------------------------------------------- */

object ConfigStore {
    private const val PREFS = "replay_player"
    private const val KEY_CONFIG = "config"
    private const val KEY_WIFI_ONLY = "download_wifi_only"
    private const val KEY_LIMIT_BYTES = "download_limit_bytes"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun loadConfig(context: Context): PlayerConfig {
        val raw = prefs(context).getString(KEY_CONFIG, null) ?: return PlayerConfig()
        return runCatching { PlayerConfig.fromJson(JSONObject(raw)) }.getOrNull() ?: PlayerConfig()
    }

    fun saveConfig(context: Context, config: PlayerConfig) {
        prefs(context).edit().putString(KEY_CONFIG, config.toJson().toString()).commit()
    }

    private fun PlayerConfig.toJson(): JSONObject = JSONObject().apply {
        put("server", server)
        put("user", user)
        put("token", token)
        put("salt", salt)
        put("client", client)
        if (deviceName != null) put("deviceName", deviceName)
        put("scrobble", scrobble)
        put("scrobblePercent", scrobblePercent)
        put("scrobbleMaxSeconds", scrobbleMaxSeconds)
        put("replayGain", replayGain)
        put("replayGainPreampDb", replayGainPreampDb)
        put("playbackSpeed", playbackSpeed)
        put("crossfadeSeconds", crossfadeSeconds)
        put("crossfadeSkipAlbums", crossfadeSkipAlbums)
    }

    fun loadDownloadSettings(context: Context): DownloadSettings {
        val p = prefs(context)
        return DownloadSettings(
            wifiOnly = p.getBoolean(KEY_WIFI_ONLY, true),
            limitBytes = p.getLong(KEY_LIMIT_BYTES, 0L),
        )
    }

    fun saveDownloadSettings(context: Context, settings: DownloadSettings) {
        prefs(context).edit()
            .putBoolean(KEY_WIFI_ONLY, settings.wifiOnly)
            .putLong(KEY_LIMIT_BYTES, settings.limitBytes)
            .commit()
    }
}
