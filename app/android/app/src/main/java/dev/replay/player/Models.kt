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
    SLEEPTIMER("sleeptimer"),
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
/* EVENTS.md v2 building blocks                                                */
/* ------------------------------------------------------------------------- */

/** What started a queue (EVENTS.md `context`). Stored per TrackItem so reorders keep it. */
data class PlayContext(
    val type: String,
    val id: String? = null,
    val name: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("type", type)
        if (!id.isNullOrBlank()) put("id", id)
        if (!name.isNullOrBlank()) put("name", name)
    }

    companion object {
        fun fromJson(obj: JSONObject?): PlayContext? {
            if (obj == null) return null
            val type = obj.optString("type", "").ifBlank { "unknown" }
            return PlayContext(
                type = type,
                id = obj.optString("id", "").takeIf { it.isNotBlank() },
                name = obj.optString("name", "").takeIf { it.isNotBlank() },
            )
        }
    }
}

/** Stable device identity sent with every record (EVENTS.md `deviceInfo`). */
data class DeviceInfo(
    val id: String,
    val kind: String,
    val model: String,
    val os: String,
    val appVersion: String,
) {
    /** [sendModel] false is the "Send device model" setting: the model key is left out. */
    fun toJson(sendModel: Boolean = true): JSONObject = JSONObject().apply {
        put("id", id)
        put("kind", kind)
        if (sendModel && model.isNotBlank()) put("model", model)
        put("os", os)
        if (appVersion.isNotBlank()) put("appVersion", appVersion)
    }

    companion object {
        fun fromJson(obj: JSONObject?): DeviceInfo? {
            if (obj == null) return null
            val id = obj.optString("id", "")
            if (id.isBlank()) return null
            return DeviceInfo(
                id = id,
                kind = obj.optString("kind", "phone"),
                model = obj.optString("model", ""),
                os = obj.optString("os", ""),
                appVersion = obj.optString("appVersion", ""),
            )
        }
    }
}

/* ------------------------------------------------------------------------- */
/* Core models                                                                 */
/* ------------------------------------------------------------------------- */

data class TrackArtist(
    val id: String? = null,
    val name: String,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("name", name)
        if (!id.isNullOrBlank()) put("id", id)
    }

    companion object {
        fun fromJson(obj: JSONObject): TrackArtist? {
            val name = obj.optString("name", "").trim()
            if (name.isEmpty()) return null
            return TrackArtist(
                id = obj.optString("id", "").takeIf { it.isNotBlank() },
                name = name,
            )
        }

        fun listToJson(artists: List<TrackArtist>): JSONArray =
            JSONArray().apply { artists.forEach { put(it.toJson()) } }

        fun listFromJson(array: JSONArray?): List<TrackArtist> {
            if (array == null) return emptyList()
            val result = ArrayList<TrackArtist>(array.length())
            for (i in 0 until array.length()) {
                array.optJSONObject(i)?.let { fromJson(it)?.let(result::add) }
            }
            return result
        }
    }
}

data class TrackItem(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val albumId: String? = null,
    val artistId: String? = null,
    /** Every credited artist from OpenSubsonic; empty when the server does not list them. */
    val artists: List<TrackArtist> = emptyList(),
    val trackNumber: Int? = null,
    val durationMs: Long = 0L,
    val coverUrl: String? = null,
    val streamUrl: String = "",
    val downloadUrl: String? = null,
    val suffix: String? = null,
    val bitrateKbps: Int? = null,
    val transcoded: Boolean? = null,
    /** The file's own format/quality when [transcoded] (Info tab "Quality"). */
    val originalSuffix: String? = null,
    val originalBitrateKbps: Int? = null,
    val sampleRate: Int? = null,
    val bitDepth: Int? = null,
    val replayGainTrack: Double? = null,
    val replayGainAlbum: Double? = null,
    val starred: Boolean? = null,
    /** What started the queue this item belongs to, from setQueue/addNext/addToQueue. */
    val context: PlayContext? = null,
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
        if (artists.isNotEmpty()) put("artists", TrackArtist.listToJson(artists))
        if (trackNumber != null) put("trackNumber", trackNumber)
        if (coverUrl != null) put("coverUrl", coverUrl)
        if (downloadUrl != null) put("downloadUrl", downloadUrl)
        if (suffix != null) put("suffix", suffix)
        if (bitrateKbps != null) put("bitrateKbps", bitrateKbps)
        if (transcoded != null) put("transcoded", transcoded)
        if (originalSuffix != null) put("originalSuffix", originalSuffix)
        if (originalBitrateKbps != null) put("originalBitrateKbps", originalBitrateKbps)
        if (sampleRate != null) put("sampleRate", sampleRate)
        if (bitDepth != null) put("bitDepth", bitDepth)
        if (replayGainTrack != null) put("replayGainTrack", replayGainTrack)
        if (replayGainAlbum != null) put("replayGainAlbum", replayGainAlbum)
        if (starred != null) put("starred", starred)
        if (context != null) put("context", context.toJson())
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
            val bitrate = if (obj.has("bitrateKbps") && !obj.isNull("bitrateKbps")) {
                obj.optInt("bitrateKbps")
            } else null
            val transcoded = if (obj.has("transcoded") && !obj.isNull("transcoded")) {
                obj.optBoolean("transcoded")
            } else null
            val trackNumber = if (obj.has("trackNumber") && !obj.isNull("trackNumber")) {
                obj.optInt("trackNumber")
            } else null
            return TrackItem(
                id = obj.optString("id", ""),
                title = obj.optString("title", ""),
                artist = obj.optString("artist", ""),
                album = obj.optString("album", ""),
                albumId = obj.optString("albumId", "").takeIf { it.isNotBlank() },
                artistId = obj.optString("artistId", "").takeIf { it.isNotBlank() },
                artists = TrackArtist.listFromJson(obj.optJSONArray("artists")),
                trackNumber = trackNumber,
                durationMs = obj.optLong("durationMs", 0L),
                coverUrl = obj.optString("coverUrl", "").takeIf { it.isNotBlank() },
                streamUrl = obj.optString("streamUrl", ""),
                downloadUrl = obj.optString("downloadUrl", "").takeIf { it.isNotBlank() },
                suffix = obj.optString("suffix", "").takeIf { it.isNotBlank() },
                bitrateKbps = bitrate,
                transcoded = transcoded,
                originalSuffix = obj.optString("originalSuffix", "").takeIf { it.isNotBlank() },
                originalBitrateKbps = obj.optInt("originalBitrateKbps", 0).takeIf { it > 0 },
                sampleRate = obj.optInt("sampleRate", 0).takeIf { it > 0 },
                bitDepth = obj.optInt("bitDepth", 0).takeIf { it > 0 },
                replayGainTrack = gainTrack,
                replayGainAlbum = gainAlbum,
                starred = starred,
                context = PlayContext.fromJson(obj.optJSONObject("context")),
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
/* One play record (EVENTS.md v2 + local fields)                               */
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
    /* ---- EVENTS.md v2 (v = 1 for rows written before the migration) ---- */
    val v: Int = 2,
    val deviceInfo: DeviceInfo? = null,
    val tzOffsetMin: Int = 0,
    val startPositionMs: Long = 0L,
    var endPositionMs: Long? = null,
    var seekFwdMs: Long = 0L,
    var seekBackMs: Long = 0L,
    val context: PlayContext? = null,
    val queuePosition: Int? = null,
    var repeat: String = "off",
    val network: String? = null,
    var outputType: String? = null,
    var outputName: String? = null,
    var stallMs: Long = 0L,
    val formatCodec: String? = null,
    val formatBitrateKbps: Int? = null,
    val formatTranscoded: Boolean? = null,
    var foregroundMs: Long = 0L,
    var screenOffMs: Long = 0L,
    var lyricsMs: Long = 0L,
    var speed: Double? = null,
    var crossfadeMs: Long = 0L,
    var starred: Boolean? = null,
    var rating: Int? = null,
    val albumId: String? = null,
    val artistId: String? = null,
    val trackNumber: Int? = null,
    /** Every credited artist (v2, from TrackItem); empty means split `artist` for stats. */
    val artists: List<TrackArtist> = emptyList(),
    /** Last upload rejection (local only; a non-null value keeps it out of automatic retries). */
    var uploadError: String? = null,
) {
    private fun outputJson(): JSONObject? {
        val type = outputType ?: return null
        return JSONObject().apply {
            put("type", type)
            if (!outputName.isNullOrBlank()) put("name", outputName)
        }
    }

    private fun formatJson(): JSONObject? {
        if (formatCodec.isNullOrBlank() && formatBitrateKbps == null &&
            formatTranscoded == null
        ) return null
        return JSONObject().apply {
            if (!formatCodec.isNullOrBlank()) put("codec", formatCodec)
            if (formatBitrateKbps != null) put("bitrateKbps", formatBitrateKbps)
            if (formatTranscoded != null) put("transcoded", formatTranscoded)
        }
    }

    /**
     * The v2 keys stored in the `extra` column. Kept separate from [toJson] because the local
     * database always keeps the full record (model and output names included); the privacy
     * switches are applied when uploading.
     */
    fun extraJson(): JSONObject = JSONObject().apply {
        put("v", 2)
        deviceInfo?.let { put("deviceInfo", it.toJson(sendModel = true)) }
        put("tzOffsetMin", tzOffsetMin)
        put("startPositionMs", startPositionMs)
        endPositionMs?.let { put("endPositionMs", it) }
        put("seekFwdMs", seekFwdMs)
        put("seekBackMs", seekBackMs)
        context?.let { put("context", it.toJson()) }
        queuePosition?.let { put("queuePosition", it) }
        put("repeat", repeat)
        network?.let { put("network", it) }
        outputJson()?.let { put("output", it) }
        put("stallMs", stallMs)
        formatJson()?.let { put("format", it) }
        put("foregroundMs", foregroundMs)
        put("screenOffMs", screenOffMs)
        put("lyricsMs", lyricsMs)
        speed?.let { put("speed", it) }
        put("crossfadeMs", crossfadeMs)
        starred?.let { put("starred", it) }
        rating?.let { put("rating", it) }
        albumId?.let { put("albumId", it) }
        artistId?.let { put("artistId", it) }
        trackNumber?.let { put("trackNumber", it) }
        if (artists.isNotEmpty()) put("artists", TrackArtist.listToJson(artists))
    }

    /**
     * The record as Replay expects it. [sendModel] / [sendOutputNames] are the Settings privacy
     * switches: when off the corresponding hardware name is left out of the upload.
     */
    fun toJson(sendModel: Boolean = true, sendOutputNames: Boolean = true): JSONObject =
        JSONObject().apply {
            if (v >= 2) put("v", 2)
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
            if (v >= 2) {
                deviceInfo?.let { put("deviceInfo", it.toJson(sendModel)) }
                put("tzOffsetMin", tzOffsetMin)
                put("startPositionMs", startPositionMs)
                endPositionMs?.let { put("endPositionMs", it) }
                put("seekMs", JSONObject().apply {
                    put("fwd", seekFwdMs)
                    put("back", seekBackMs)
                })
                context?.let { put("context", it.toJson()) }
                queuePosition?.let { put("queuePosition", it) }
                put("repeat", repeat)
                network?.let { put("network", it) }
                outputJson()?.let { output ->
                    if (!sendOutputNames) output.remove("name")
                    put("output", output)
                }
                put("stallMs", stallMs)
                formatJson()?.let { put("format", it) }
                put("foregroundMs", foregroundMs)
                put("screenOffMs", screenOffMs)
                put("lyricsMs", lyricsMs)
                speed?.let { put("speed", it) }
                put("crossfadeMs", crossfadeMs)
                starred?.let { put("starred", it) }
                rating?.let { put("rating", it) }
            }
            put("track", JSONObject().apply {
                put("title", title)
                put("artist", artist)
                put("album", album)
                put("durationMs", durationMs)
                put("navidromeId", navidromeId)
                if (v >= 2) {
                    albumId?.let { put("albumId", it) }
                    artistId?.let { put("artistId", it) }
                    trackNumber?.let { put("trackNumber", it) }
                    if (artists.isNotEmpty()) put("artists", TrackArtist.listToJson(artists))
                }
            })
            put("localFromDownload", localFromDownload)
            put("localScrobbled", localScrobbled)
            put("localSynced", localSynced)
            uploadError?.let { put("localUploadError", it) }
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
