package dev.replay.player

import android.content.Context
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/**
 * Download manager: two coroutine workers, plain HttpURLConnection, files under
 * filesDir/music/<id>.<suffix>, covers under filesDir/covers/<albumId or id>.jpg.
 * Progress and status live in SQLite so a process restart re-queues queued/downloading
 * tracks.
 */
class Downloads private constructor(private val context: Context) {

    companion object {
        private const val CHUNK = 64 * 1024
        private const val PROGRESS_INTERVAL_MS = 500L

        @Volatile private var instance: Downloads? = null

        fun get(context: Context): Downloads =
            instance ?: synchronized(this) {
                instance ?: Downloads(context.applicationContext).also { instance = it }
            }
    }

    data class DownloadJob(val item: TrackItem)

    data class LocalFile(val audio: File, val coverPath: String?)

    data class Snapshot(
        val tracks: List<DownloadedTrack>,
        val usedBytes: Long,
        val freeBytes: Long,
    )

    /** Live queue totals for the download foreground-service notification. */
    data class StatusSnapshot(
        val queued: Int,
        val downloading: Int,
        val failed: Int,
        val batchDone: Int,
        val batchTotal: Int,
        val currentTitle: String?,
        val waitingForWifi: Boolean,
    ) {
        val hasWork: Boolean get() = queued > 0 || downloading > 0
    }

    private class StorageLimitException : Exception()

    private val db = Db.get(context)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val channel = Channel<DownloadJob>(Channel.UNLIMITED)
    private val lock = Any()
    private val queued = HashSet<String>()
    /** Ids of the latest download action, for the notification's "12 of 355" progress. */
    private val batchIds = LinkedHashSet<String>()
    private val cancelled = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())
    private val lastProgressEmit = ConcurrentHashMap<String, Long>()

    @Volatile private var workersStarted = false
    @Volatile private var settings = ConfigStore.loadDownloadSettings(context)
    @Volatile private var localCache: Map<String, LocalFile> = emptyMap()

    private val musicDir: File
        get() = File(context.filesDir, "music")
    private val coversDir: File
        get() = File(context.filesDir, "covers")

    /** Idempotent: creates dirs, loads the downloaded-file cache and re-queues leftovers. */
    @Synchronized
    fun init() {
        if (workersStarted) return
        workersStarted = true
        musicDir.mkdirs()
        coversDir.mkdirs()
        refreshCache()
        repeat(2) {
            scope.launch { workerLoop() }
        }
        scope.launch {
            runCatching {
                val leftovers = db.queuedDownloads()
                if (leftovers.isEmpty()) return@runCatching
                noteBatch(leftovers.map { it.item }, reset = false)
                for (row in leftovers) {
                    db.resetDownloadQueued(row.id)
                    enqueueInternal(row.item)
                }
                DownloadService.start(context)
            }
        }
    }

    fun downloadSettings(): DownloadSettings = settings

    fun updateSettings(newSettings: DownloadSettings) {
        settings = newSettings
        ConfigStore.saveDownloadSettings(context, newSettings)
    }

    suspend fun enqueue(items: List<TrackItem>, group: DownloadGroup) {
        init()
        // Start a fresh batch unless other downloads are still queued or running.
        val batchWasIdle = db.queuedDownloads().isEmpty()
        var work = false
        for (item in items) {
            if (item.id.isBlank()) continue
            val existing = db.getDownload(item.id)
            if (existing != null) {
                db.addDownloadGroup(item.id, group)
                when (existing.status) {
                    DownloadStatus.DONE -> emitRow(item.id)
                    DownloadStatus.FAILED -> {
                        db.resetDownloadQueued(item.id)
                        enqueueInternal(item)
                        work = true
                    }
                    else -> {
                        // Already queued/downloading; the group was added above.
                        work = true
                    }
                }
            } else {
                db.insertDownload(item, group, System.currentTimeMillis())
                emitRow(item.id)
                enqueueInternal(item)
                work = true
            }
        }
        if (!work) return
        noteBatch(items, reset = batchWasIdle)
        DownloadService.start(context)
    }

    fun snapshot(): Snapshot {
        init()
        val tracks = db.listDownloads()
        return Snapshot(
            tracks = tracks,
            usedBytes = usedBytes(),
            freeBytes = context.filesDir.usableSpace,
        )
    }

    /** Queue totals and current track, polled by [DownloadService] for its notification. */
    fun statusSnapshot(): StatusSnapshot {
        init()
        val rows = db.listDownloads()
        val byId = rows.associateBy { it.id }
        val batch = synchronized(lock) { batchIds.toList() }
        val current = rows.firstOrNull { it.status == DownloadStatus.DOWNLOADING }
        val queued = rows.count { it.status == DownloadStatus.QUEUED }
        val downloading = rows.count { it.status == DownloadStatus.DOWNLOADING }
        val failed = rows.count { it.status == DownloadStatus.FAILED }
        return StatusSnapshot(
            queued = queued,
            downloading = downloading,
            failed = failed,
            batchDone = batch.count { byId[it]?.status == DownloadStatus.DONE },
            batchTotal = batch.size,
            currentTitle = current?.item?.title?.takeIf { it.isNotBlank() },
            waitingForWifi = queued > 0 && settings.wifiOnly && !NetworkMonitor.wifi,
        )
    }

    fun localFile(track: TrackItem): File? =
        localCache[track.id]?.audio?.takeIf { it.exists() }

    fun localCover(track: TrackItem): String? =
        localCache[track.id]?.coverPath?.takeIf { it.isNotBlank() && File(it).exists() }

    fun fileFor(track: TrackItem): File =
        File(musicDir, "${sanitize(track.id)}.${suffixOf(track)}")

    suspend fun delete(ids: List<String>) {
        if (ids.isEmpty()) return
        cancelled.addAll(ids)
        for (id in ids) {
            synchronized(lock) { queued.remove(id) }
            val row = db.getDownload(id)
            if (row != null) {
                val audio = fileFor(row.item)
                audio.delete()
                File(audio.parentFile, audio.name + ".part").delete()
                row.coverPath?.let { cover ->
                    val stillUsed = db.listDownloads().any {
                        it.id != id && it.coverPath == cover
                    }
                    if (!stillUsed) File(cover).delete()
                }
                db.deleteDownload(id)
            }
        }
        refreshCache()
    }

    suspend fun deleteAll() {
        db.listDownloads().forEach { cancelled.add(it.id) }
        synchronized(lock) { queued.clear() }
        musicDir.listFiles()?.forEach { it.delete() }
        coversDir.listFiles()?.forEach { it.delete() }
        db.clearDownloads()
        refreshCache()
    }

    /** Cancel every queued or in-progress download (the notification's "Cancel all"). */
    suspend fun cancelAll() {
        val ids = db.queuedDownloads().map { it.id }
        if (ids.isNotEmpty()) delete(ids)
    }

    /* --------------------------------------------------------------------- */
    /* Workers                                                                */
    /* --------------------------------------------------------------------- */

    private suspend fun workerLoop() {
        for (job in channel) {
            synchronized(lock) { queued.remove(job.item.id) }
            try {
                process(job.item)
            } catch (_: CancellationException) {
                // Deleted mid-download; the part file was removed in process().
            } catch (_: Exception) {
                // process() records failures; never let a worker die.
            }
        }
    }

    private fun enqueueInternal(item: TrackItem) {
        synchronized(lock) {
            if (!queued.add(item.id)) return
        }
        cancelled.remove(item.id)
        channel.trySend(DownloadJob(item))
    }

    private fun noteBatch(items: List<TrackItem>, reset: Boolean) {
        val ids = items.map { it.id }.filter { it.isNotBlank() }
        if (ids.isEmpty()) return
        synchronized(lock) {
            if (reset) batchIds.clear()
            batchIds.addAll(ids)
        }
    }

    private suspend fun process(item: TrackItem) {
        if (cancelled.contains(item.id)) return
        var row = db.getDownload(item.id) ?: return
        if (row.status == DownloadStatus.DONE) return

        while (settings.wifiOnly && !NetworkMonitor.wifi) {
            if (cancelled.contains(item.id)) return
            delay(2000)
        }
        if (cancelled.contains(item.id)) return
        row = db.getDownload(item.id) ?: return
        if (row.status == DownloadStatus.DONE) return

        val source = item.downloadUrl?.takeIf { it.isNotBlank() }
            ?: item.streamUrl.takeIf { it.isNotBlank() }
        if (source == null) {
            fail(item, "no download URL")
            return
        }

        db.updateDownload(item.id, DownloadStatus.DOWNLOADING, 0L, 0L, null)
        emitRow(item.id)

        val target = fileFor(item)
        val part = File(target.parentFile, target.name + ".part")
        var connection: HttpURLConnection? = null
        var written = 0L
        var reportedBytes = 0L
        var total = 0L
        try {
            target.parentFile?.mkdirs()
            part.delete()
            val baseUsed = usedBytes()

            connection = (URL(source).openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = true
                setRequestProperty("Accept-Encoding", "identity")
            }
            val conn = connection!!
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("HTTP $code")
            total = conn.contentLengthLong.takeIf { it > 0 } ?: 0L
            if (settings.limitBytes > 0 && baseUsed + total > settings.limitBytes) {
                throw StorageLimitException()
            }

            conn.inputStream.use { input ->
                BufferedOutputStream(FileOutputStream(part)).use { output ->
                    val buffer = ByteArray(CHUNK)
                    while (true) {
                        if (cancelled.contains(item.id)) throw CancellationException()
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        written += read
                        if (settings.limitBytes > 0 && baseUsed + written > settings.limitBytes) {
                            throw StorageLimitException()
                        }
                        if (SystemClock.elapsedRealtime() - (lastProgressEmit[item.id] ?: 0L) >= PROGRESS_INTERVAL_MS) {
                            lastProgressEmit[item.id] = SystemClock.elapsedRealtime()
                            // Battery breakdown: count bytes as they hit the disk, not as the
                            // process-wide TrafficStats delta (which also sees playback).
                            val fresh = written - reportedBytes
                            if (fresh > 0) {
                                EnergyStats.addDownloadBytes(fresh)
                                reportedBytes = written
                            }
                            db.updateDownload(item.id, DownloadStatus.DOWNLOADING, written, total, null)
                            emitRow(item.id)
                        }
                    }
                    output.flush()
                }
            }

            if (cancelled.contains(item.id) || db.getDownload(item.id) == null) {
                part.delete()
                return
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
            if (cancelled.contains(item.id) || db.getDownload(item.id) == null) {
                target.delete()
                return
            }
            val cover = downloadCover(item)
            val finalBytes = target.length()
            val finalTotal = if (total > 0) maxOf(total, finalBytes) else finalBytes
            db.updateDownload(item.id, DownloadStatus.DONE, finalBytes, finalTotal, null)
            db.setDownloadCover(item.id, cover)
            refreshCache()
            emitRow(item.id)
        } catch (_: StorageLimitException) {
            part.delete()
            fail(item, "storage limit")
        } catch (_: CancellationException) {
            part.delete()
        } catch (e: Exception) {
            part.delete()
            fail(item, e.message ?: "download failed")
        } finally {
            // Flush the tail of a download shorter than one progress interval.
            val fresh = written - reportedBytes
            if (fresh > 0) EnergyStats.addDownloadBytes(fresh)
            lastProgressEmit.remove(item.id)
            connection?.let { runCatching { it.disconnect() } }
        }
    }

    private fun fail(item: TrackItem, message: String) {
        DiagLog.log("download failed id=${item.id} title=${DiagLog.safe(item.title)}: ${DiagLog.safe(message)}")
        db.updateDownload(item.id, DownloadStatus.FAILED, 0L, 0L, message)
        emitRow(item.id)
    }

    private fun downloadCover(item: TrackItem): String? {
        val coverUrl = item.coverUrl?.takeIf { it.isNotBlank() } ?: return null
        val name = sanitize(item.albumId?.takeIf { it.isNotBlank() } ?: item.id)
        DiagLog.log("download cover id=${item.id} url=${DiagLog.stripUrl(coverUrl)}")
        val target = File(coversDir, "$name.jpg")
        if (target.exists() && target.length() > 0) return target.absolutePath

        val part = File(target.parentFile, target.name + ".part")
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(coverUrl).openConnection() as HttpURLConnection).apply {
                connectTimeout = 10_000
                readTimeout = 20_000
                instanceFollowRedirects = true
            }
            val conn = connection!!
            val code = conn.responseCode
            if (code !in 200..299) return null
            conn.inputStream.use { input ->
                BufferedOutputStream(FileOutputStream(part)).use { output ->
                    input.copyTo(output)
                }
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
            target.absolutePath
        } catch (e: Exception) {
            DiagLog.log("download cover failed id=${item.id}: ${DiagLog.safe(e.message)}")
            part.delete()
            null
        } finally {
            connection?.let { runCatching { it.disconnect() } }
        }
    }

    private fun emitRow(id: String) {
        val row = db.getDownload(id) ?: return
        EventBus.emitDownloads(JSONObject().put("track", row.toJson()))
    }

    /* --------------------------------------------------------------------- */
    /* Files                                                                  */
    /* --------------------------------------------------------------------- */

    @Synchronized
    private fun refreshCache() {
        val next = HashMap<String, LocalFile>()
        for (row in db.listDownloads()) {
            if (row.status != DownloadStatus.DONE) continue
            val audio = fileFor(row.item)
            if (audio.exists()) {
                next[row.id] = LocalFile(audio, row.coverPath)
            }
        }
        localCache = next
    }

    private fun usedBytes(): Long = dirSize(musicDir) + dirSize(coversDir)

    private fun dirSize(dir: File): Long =
        if (!dir.exists()) 0L else dir.walkTopDown().filter { it.isFile }.sumOf { it.length() }

    private fun suffixOf(track: TrackItem): String {
        val raw = track.suffix?.lowercase()?.filter { it.isLetterOrDigit() }?.take(8)
        return raw?.takeIf { it.isNotEmpty() } ?: "audio"
    }

    private fun sanitize(value: String): String {
        val cleaned = value.map {
            if (it.isLetterOrDigit() || it == '-' || it == '_') it else '_'
        }.joinToString("")
        return cleaned.take(80).ifEmpty { "file" }
    }
}
