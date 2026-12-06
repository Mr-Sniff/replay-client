package dev.replay.player

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

/**
 * Plain SQLiteOpenHelper. No Room, no KSP: three small tables.
 *
 * - plays: one row per play (EVENTS.md record + local fields + checkpointMs)
 * - pending_scrobbles: scrobbles that failed and wait for the network
 * - downloads: one row per downloaded or downloading track
 */
class Db private constructor(context: Context) :
    SQLiteOpenHelper(context.applicationContext, DB_NAME, null, DB_VERSION) {

    companion object {
        private const val DB_NAME = "replay.db"
        /** v2 added the EVENTS.md v2 `extra` JSON column and `uploadError`. */
        private const val DB_VERSION = 2

        @Volatile private var instance: Db? = null

        fun get(context: Context): Db =
            instance ?: synchronized(this) {
                instance ?: Db(context.applicationContext).also { instance = it }
            }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE plays (
                id TEXT PRIMARY KEY NOT NULL,
                device TEXT NOT NULL,
                source TEXT NOT NULL,
                player TEXT NOT NULL,
                startMs INTEGER NOT NULL,
                endMs INTEGER,
                msPlayed INTEGER NOT NULL,
                reasonStart TEXT NOT NULL,
                reasonEnd TEXT,
                seeks INTEGER NOT NULL,
                offline INTEGER NOT NULL,
                shuffle INTEGER NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                album TEXT NOT NULL,
                durationMs INTEGER NOT NULL,
                navidromeId TEXT NOT NULL,
                localFromDownload INTEGER NOT NULL,
                localScrobbled INTEGER NOT NULL,
                localSynced INTEGER NOT NULL,
                checkpointMs INTEGER NOT NULL,
                extra TEXT,
                uploadError TEXT
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX idx_plays_start ON plays(startMs)")
        db.execSQL(
            """
            CREATE TABLE pending_scrobbles (
                rowId INTEGER PRIMARY KEY AUTOINCREMENT,
                playId TEXT NOT NULL,
                songId TEXT NOT NULL,
                startMs INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                UNIQUE(playId, songId)
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE downloads (
                id TEXT PRIMARY KEY NOT NULL,
                itemJson TEXT NOT NULL,
                status TEXT NOT NULL,
                bytes INTEGER NOT NULL,
                totalBytes INTEGER NOT NULL,
                error TEXT,
                coverPath TEXT,
                groupsJson TEXT NOT NULL,
                addedAt INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // v1 -> v2: EVENTS.md v2 fields live in one JSON column, upload bookkeeping in another.
        // Never drop anything: existing rows simply stay v1 (extra = NULL, v = 1).
        if (oldVersion < 2) {
            db.execSQL("ALTER TABLE plays ADD COLUMN extra TEXT")
            db.execSQL("ALTER TABLE plays ADD COLUMN uploadError TEXT")
        }
    }

    /* --------------------------------------------------------------------- */
    /* Plays                                                                  */
    /* --------------------------------------------------------------------- */

    fun insertPlay(play: PlayEvent) {
        writableDatabase.insertWithOnConflict(
            "plays", null, playValues(play), SQLiteDatabase.CONFLICT_REPLACE
        )
    }

    fun updatePlay(play: PlayEvent) {
        writableDatabase.update("plays", playValues(play), "id = ?", arrayOf(play.id))
    }

    fun deletePlay(id: String) {
        writableDatabase.delete("plays", "id = ?", arrayOf(id))
    }

    fun clearPlays() {
        writableDatabase.delete("plays", null, null)
    }

    fun setPlayScrobbled(id: String) {
        val values = ContentValues().apply { put("localScrobbled", 1) }
        writableDatabase.update("plays", values, "id = ?", arrayOf(id))
    }

    /* --------------------------------------------------------------------- */
    /* Replay upload bookkeeping                                              */
    /* --------------------------------------------------------------------- */

    /** Closed records that were never accepted and have no rejection waiting for a manual retry. */
    fun pendingUploadPlays(limit: Int): List<PlayEvent> {
        val result = ArrayList<PlayEvent>()
        readableDatabase.query(
            "plays", null,
            "endMs IS NOT NULL AND localSynced = 0 AND uploadError IS NULL",
            null, null, null, "startMs ASC", limit.coerceIn(1, 500).toString()
        ).use { cursor ->
            while (cursor.moveToNext()) result.add(readPlay(cursor))
        }
        return result
    }

    fun waitingUploadCount(): Int = countWhere(
        "endMs IS NOT NULL AND localSynced = 0 AND uploadError IS NULL"
    )

    fun rejectedUploadCount(): Int = countWhere("uploadError IS NOT NULL")

    fun lastUploadError(): String? {
        readableDatabase.query(
            "plays", arrayOf("uploadError"), "uploadError IS NOT NULL",
            null, null, null, "startMs DESC", "1"
        ).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }

    fun markPlaysSynced(ids: List<String>) {
        if (ids.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            val values = ContentValues().apply {
                put("localSynced", 1)
                putNull("uploadError")
            }
            for (id in ids) db.update("plays", values, "id = ?", arrayOf(id))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun markPlayRejected(id: String, error: String) {
        val values = ContentValues().apply {
            put("localSynced", 0)
            put("uploadError", error.take(500))
        }
        writableDatabase.update("plays", values, "id = ?", arrayOf(id))
    }

    /** Clear the rejection marks so the next sync tries those records again. */
    fun retryRejectedPlays(): Int {
        val values = ContentValues().apply { putNull("uploadError") }
        return writableDatabase.update("plays", values, "uploadError IS NOT NULL", null)
    }

    private fun countWhere(where: String): Int {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM plays WHERE $where", null).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
    }

    /**
     * Called once when the process starts: any record that is still open was orphaned by a
     * previous process. Close it at its last checkpoint, as "appclose".
     */
    fun closeOpenPlaysOnStartup() {
        writableDatabase.execSQL(
            "UPDATE plays SET endMs = checkpointMs, reasonEnd = ? WHERE endMs IS NULL",
            arrayOf<Any?>(ReasonEnd.APPCLOSE.wire)
        )
    }

    fun getPlays(limit: Int, beforeStart: Long?, sinceStart: Long?): List<PlayEvent> {
        val where = ArrayList<String>()
        val args = ArrayList<String>()
        if (beforeStart != null) {
            where.add("startMs < ?")
            args.add(beforeStart.toString())
        }
        if (sinceStart != null) {
            where.add("startMs >= ?")
            args.add(sinceStart.toString())
        }
        val cursor = readableDatabase.query(
            "plays",
            null,
            if (where.isEmpty()) null else where.joinToString(" AND "),
            if (args.isEmpty()) null else args.toTypedArray(),
            null,
            null,
            "startMs DESC",
            limit.coerceIn(1, 2000).toString()
        )
        val result = ArrayList<PlayEvent>(cursor.count)
        cursor.use {
            while (it.moveToNext()) {
                result.add(readPlay(it))
            }
        }
        return result
    }

    private fun playValues(play: PlayEvent): ContentValues = ContentValues().apply {
        put("id", play.id)
        put("device", play.device)
        put("source", play.source)
        put("player", play.player)
        put("startMs", play.startMs)
        val end = play.endMs
        if (end != null) put("endMs", end) else putNull("endMs")
        put("msPlayed", play.msPlayed)
        put("reasonStart", play.reasonStart.wire)
        val reasonEnd = play.reasonEnd
        if (reasonEnd != null) put("reasonEnd", reasonEnd.wire) else putNull("reasonEnd")
        put("seeks", play.seeks)
        put("offline", if (play.offline) 1 else 0)
        put("shuffle", if (play.shuffle) 1 else 0)
        put("title", play.title)
        put("artist", play.artist)
        put("album", play.album)
        put("durationMs", play.durationMs)
        put("navidromeId", play.navidromeId)
        put("localFromDownload", if (play.localFromDownload) 1 else 0)
        put("localScrobbled", if (play.localScrobbled) 1 else 0)
        put("localSynced", if (play.localSynced) 1 else 0)
        put("checkpointMs", play.checkpointMs)
        if (play.v >= 2) put("extra", play.extraJson().toString()) else putNull("extra")
        val uploadError = play.uploadError
        if (uploadError != null) put("uploadError", uploadError) else putNull("uploadError")
    }

    private fun readPlay(cursor: Cursor): PlayEvent {
        val extra = cursor.optStr("extra")?.let {
            runCatching { JSONObject(it) }.getOrNull()
        }
        val deviceInfo = DeviceInfo.fromJson(extra?.optJSONObject("deviceInfo"))
        return PlayEvent(
            id = cursor.str("id"),
            device = cursor.str("device"),
            source = cursor.str("source"),
            player = cursor.str("player"),
            startMs = cursor.lng("startMs"),
            endMs = if (cursor.isNull(cursor.col("endMs"))) null else cursor.lng("endMs"),
            msPlayed = cursor.lng("msPlayed"),
            reasonStart = ReasonStart.fromWire(cursor.str("reasonStart")),
            reasonEnd = if (cursor.isNull(cursor.col("reasonEnd"))) {
                null
            } else ReasonEnd.fromWire(cursor.str("reasonEnd")),
            seeks = cursor.int("seeks"),
            offline = cursor.bool("offline"),
            shuffle = cursor.bool("shuffle"),
            title = cursor.str("title"),
            artist = cursor.str("artist"),
            album = cursor.str("album"),
            durationMs = cursor.lng("durationMs"),
            navidromeId = cursor.str("navidromeId"),
            localFromDownload = cursor.bool("localFromDownload"),
            localScrobbled = cursor.bool("localScrobbled"),
            localSynced = cursor.bool("localSynced"),
            checkpointMs = cursor.lng("checkpointMs"),
            v = extra?.optInt("v", 1) ?: 1,
            deviceInfo = deviceInfo,
            tzOffsetMin = extra?.optInt("tzOffsetMin", 0) ?: 0,
            startPositionMs = extra?.optLong("startPositionMs", 0L) ?: 0L,
            endPositionMs = if (extra != null && extra.has("endPositionMs")) {
                extra.optLong("endPositionMs")
            } else null,
            seekFwdMs = extra?.optLong("seekFwdMs", 0L) ?: 0L,
            seekBackMs = extra?.optLong("seekBackMs", 0L) ?: 0L,
            context = PlayContext.fromJson(extra?.optJSONObject("context")),
            queuePosition = if (extra != null && extra.has("queuePosition")) {
                extra.optInt("queuePosition")
            } else null,
            repeat = extra?.optString("repeat", "off") ?: "off",
            network = extra?.optString("network", "")?.takeIf { it.isNotBlank() },
            outputType = extra?.optJSONObject("output")?.optString("type"),
            outputName = extra?.optJSONObject("output")?.optString("name", "")
                ?.takeIf { it.isNotBlank() },
            stallMs = extra?.optLong("stallMs", 0L) ?: 0L,
            formatCodec = extra?.optJSONObject("format")?.optString("codec", "")
                ?.takeIf { it.isNotBlank() },
            formatBitrateKbps = extra?.optJSONObject("format")?.optInt("bitrateKbps"),
            formatTranscoded = extra?.optJSONObject("format")?.let {
                if (it.has("transcoded")) it.optBoolean("transcoded") else null
            },
            foregroundMs = extra?.optLong("foregroundMs", 0L) ?: 0L,
            screenOffMs = extra?.optLong("screenOffMs", 0L) ?: 0L,
            lyricsMs = extra?.optLong("lyricsMs", 0L) ?: 0L,
            speed = extra?.let { if (it.has("speed")) it.optDouble("speed") else null },
            crossfadeMs = extra?.optLong("crossfadeMs", 0L) ?: 0L,
            starred = extra?.let { if (it.has("starred")) it.optBoolean("starred") else null },
            rating = extra?.let { if (it.has("rating")) it.optInt("rating") else null },
            albumId = extra?.optString("albumId", "")?.takeIf { it.isNotBlank() },
            artistId = extra?.optString("artistId", "")?.takeIf { it.isNotBlank() },
            trackNumber = extra?.let { if (it.has("trackNumber")) it.optInt("trackNumber") else null },
            artists = TrackArtist.listFromJson(extra?.optJSONArray("artists")),
            uploadError = cursor.optStr("uploadError"),
        )
    }

    /* --------------------------------------------------------------------- */
    /* Pending scrobbles                                                       */
    /* --------------------------------------------------------------------- */

    data class PendingScrobble(
        val rowId: Long,
        val playId: String,
        val songId: String,
        val startMs: Long,
    )

    fun addPendingScrobble(playId: String, songId: String, startMs: Long) {
        val values = ContentValues().apply {
            put("playId", playId)
            put("songId", songId)
            put("startMs", startMs)
        }
        writableDatabase.insertWithOnConflict(
            "pending_scrobbles", null, values, SQLiteDatabase.CONFLICT_IGNORE
        )
    }

    fun listPendingScrobbles(limit: Int): List<PendingScrobble> {
        val result = ArrayList<PendingScrobble>()
        readableDatabase.query(
            "pending_scrobbles", null, null, null, null, null,
            "rowId ASC", limit.coerceIn(1, 500).toString()
        ).use { cursor ->
            while (cursor.moveToNext()) {
                result.add(
                    PendingScrobble(
                        rowId = cursor.lng("rowId"),
                        playId = cursor.str("playId"),
                        songId = cursor.str("songId"),
                        startMs = cursor.lng("startMs"),
                    )
                )
            }
        }
        return result
    }

    fun deletePendingScrobble(rowId: Long) {
        writableDatabase.delete("pending_scrobbles", "rowId = ?", arrayOf(rowId.toString()))
    }

    fun incrementPendingAttempts(rowId: Long) {
        writableDatabase.execSQL(
            "UPDATE pending_scrobbles SET attempts = attempts + 1 WHERE rowId = ?",
            arrayOf(rowId)
        )
    }

    fun pendingScrobbleCount(): Int {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM pending_scrobbles", null).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
    }

    /* --------------------------------------------------------------------- */
    /* Downloads                                                                */
    /* --------------------------------------------------------------------- */

    fun getDownload(id: String): DownloadedTrack? {
        readableDatabase.query(
            "downloads", null, "id = ?", arrayOf(id), null, null, null, "1"
        ).use { cursor ->
            return if (cursor.moveToFirst()) readDownload(cursor) else null
        }
    }

    fun listDownloads(): List<DownloadedTrack> {
        val result = ArrayList<DownloadedTrack>()
        readableDatabase.query(
            "downloads", null, null, null, null, null, "addedAt ASC"
        ).use { cursor ->
            while (cursor.moveToNext()) {
                readDownload(cursor)?.let { result.add(it) }
            }
        }
        return result
    }

    fun queuedDownloads(): List<DownloadedTrack> =
        listDownloads().filter {
            it.status == DownloadStatus.QUEUED || it.status == DownloadStatus.DOWNLOADING
        }

    fun insertDownload(item: TrackItem, group: DownloadGroup, addedAtMs: Long) {
        val values = ContentValues().apply {
            put("id", item.id)
            put("itemJson", item.toJson().toString())
            put("status", DownloadStatus.QUEUED)
            put("bytes", 0L)
            put("totalBytes", 0L)
            put("groupsJson", JSONArray().apply { put(group.toJson()) }.toString())
            put("addedAt", addedAtMs)
        }
        writableDatabase.insertWithOnConflict(
            "downloads", null, values, SQLiteDatabase.CONFLICT_IGNORE
        )
    }

    @Synchronized
    fun addDownloadGroup(id: String, group: DownloadGroup) {
        val row = getDownload(id) ?: return
        if (row.groups.any { it.sameAs(group) }) return
        val groups = row.groups + group
        val values = ContentValues().apply {
            put("groupsJson", groupsToJson(groups).toString())
        }
        writableDatabase.update("downloads", values, "id = ?", arrayOf(id))
    }

    fun updateDownload(id: String, status: String, bytes: Long, totalBytes: Long, error: String?) {
        val values = ContentValues().apply {
            put("status", status)
            put("bytes", bytes)
            put("totalBytes", totalBytes)
            if (error != null) put("error", error) else putNull("error")
        }
        writableDatabase.update("downloads", values, "id = ?", arrayOf(id))
    }

    fun setDownloadCover(id: String, coverPath: String?) {
        val values = ContentValues().apply {
            if (coverPath != null) put("coverPath", coverPath) else putNull("coverPath")
        }
        writableDatabase.update("downloads", values, "id = ?", arrayOf(id))
    }

    fun resetDownloadQueued(id: String) {
        val values = ContentValues().apply {
            put("status", DownloadStatus.QUEUED)
            put("bytes", 0L)
            putNull("error")
        }
        writableDatabase.update("downloads", values, "id = ?", arrayOf(id))
    }

    fun deleteDownload(id: String) {
        writableDatabase.delete("downloads", "id = ?", arrayOf(id))
    }

    fun clearDownloads() {
        writableDatabase.delete("downloads", null, null)
    }

    private fun readDownload(cursor: Cursor): DownloadedTrack? {
        val item = TrackItem.fromJson(cursor.str("itemJson")) ?: return null
        return DownloadedTrack(
            id = cursor.str("id"),
            status = cursor.str("status"),
            bytes = cursor.lng("bytes"),
            totalBytes = cursor.lng("totalBytes"),
            error = cursor.optStr("error"),
            item = item,
            coverPath = cursor.optStr("coverPath"),
            groups = groupsFromJson(cursor.optStr("groupsJson")),
            addedAtMs = cursor.lng("addedAt"),
        )
    }

    private fun groupsToJson(groups: List<DownloadGroup>): JSONArray =
        JSONArray().apply { groups.forEach { put(it.toJson()) } }

    private fun groupsFromJson(raw: String?): List<DownloadGroup> {
        if (raw.isNullOrBlank()) return emptyList()
        return runCatching {
            val array = JSONArray(raw)
            val result = ArrayList<DownloadGroup>(array.length())
            for (i in 0 until array.length()) {
                DownloadGroup.fromJson(array.optJSONObject(i))?.let { result.add(it) }
            }
            result
        }.getOrDefault(emptyList())
    }
}

/* ------------------------------------------------------------------------- */
/* Cursor helpers                                                             */
/* ------------------------------------------------------------------------- */

private fun Cursor.col(name: String): Int = getColumnIndexOrThrow(name)

private fun Cursor.str(name: String): String = getString(col(name))

private fun Cursor.optStr(name: String): String? {
    val index = col(name)
    return if (isNull(index)) null else getString(index)
}

private fun Cursor.lng(name: String): Long = getLong(col(name))

private fun Cursor.int(name: String): Int = getInt(col(name))

private fun Cursor.bool(name: String): Boolean = getInt(col(name)) != 0
