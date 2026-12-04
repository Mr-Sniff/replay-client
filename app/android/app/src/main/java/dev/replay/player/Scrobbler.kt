package dev.replay.player

import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * Navidrome (Subsonic) scrobbling.
 *
 * - "now playing" (submission=false) when a play opens, best effort;
 * - submission=true once the play reaches the threshold;
 * - failed submissions go to pending_scrobbles and are retried when the network comes back
 *   or every few minutes from the service.
 */
class Scrobbler(
    private val db: Db,
    private val config: () -> PlayerConfig,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val main = Handler(Looper.getMainLooper())

    @Volatile
    var onScrobbled: ((String) -> Unit)? = null

    @Volatile
    private var retrying = false

    fun nowPlaying(item: TrackItem) {
        val cfg = config()
        if (!enabled(cfg)) return
        scope.launch {
            runCatching { request(cfg, item.id, submission = false, timeMs = null) }
        }
    }

    fun submit(playId: String, item: TrackItem, startMs: Long) {
        val cfg = config()
        if (!enabled(cfg)) return
        scope.launch {
            val ok = runCatching {
                request(cfg, item.id, submission = true, timeMs = startMs)
            }.getOrDefault(false)
            if (ok) {
                db.setPlayScrobbled(playId)
                main.post { onScrobbled?.invoke(playId) }
            } else {
                DiagLog.log("scrobble failed id=${item.id} playId=$playId; queued for retry")
                db.addPendingScrobble(playId, item.id, startMs)
            }
        }
    }

    fun retryPending() {
        val cfg = config()
        if (!enabled(cfg) || !NetworkMonitor.online || retrying) return
        retrying = true
        scope.launch {
            try {
                val pending = db.listPendingScrobbles(50)
                for (row in pending) {
                    val ok = runCatching {
                        request(cfg, row.songId, submission = true, timeMs = row.startMs)
                    }.getOrDefault(false)
                    if (ok) {
                        db.deletePendingScrobble(row.rowId)
                        db.setPlayScrobbled(row.playId)
                        main.post { onScrobbled?.invoke(row.playId) }
                    } else {
                        DiagLog.log("scrobble retry failed song=${row.songId} row=${row.rowId}")
                        db.incrementPendingAttempts(row.rowId)
                    }
                }
            } catch (_: Exception) {
                // Keep the rows; the next retry will try again.
            } finally {
                retrying = false
            }
        }
    }

    private fun enabled(cfg: PlayerConfig): Boolean =
        cfg.scrobble && cfg.server.isNotBlank()

    private fun request(
        cfg: PlayerConfig,
        songId: String,
        submission: Boolean,
        timeMs: Long?,
    ): Boolean {
        val base = cfg.server.trimEnd('/')
        if (base.isEmpty() || songId.isEmpty()) return false

        val params = linkedMapOf(
            "id" to songId,
            "u" to cfg.user,
            "t" to cfg.token,
            "s" to cfg.salt,
            "v" to "1.16.1",
            "c" to cfg.client.ifBlank { "replay-player" },
            "f" to "json",
            "submission" to submission.toString(),
        )
        if (submission && timeMs != null) {
            params["time"] = timeMs.toString()
        }
        val query = params.entries.joinToString("&") { (key, value) ->
            "${enc(key)}=${enc(value)}"
        }
        val connection = URL("$base/rest/scrobble.view?$query").openConnection() as HttpURLConnection
        return try {
            connection.requestMethod = "GET"
            connection.connectTimeout = 10_000
            connection.readTimeout = 15_000
            connection.instanceFollowRedirects = true
            val code = connection.responseCode
            if (code in 200..299) {
                val body = connection.inputStream?.bufferedReader()?.use { it.readText() } ?: ""
                val status = runCatching {
                    JSONObject(body).optJSONObject("subsonic-response")?.optString("status")
                }.getOrNull()
                status == null || status == "ok"
            } else {
                false
            }
        } catch (_: Exception) {
            false
        } finally {
            runCatching { connection.disconnect() }
        }
    }

    private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")
}
