package dev.replay.player

import java.time.Instant

/**
 * In-process diagnostics ring buffer for the next phone run. Keeps the last [MAX_LINES] lines,
 * timestamped the same way as the browser side (`Instant.toString()`), so Settings → Diagnostics can
 * merge both logs by time.
 *
 * Never log a full URL: query strings carry the Subsonic token and salt.
 */
object DiagLog {
    private const val MAX_LINES = 300
    private val lines = ArrayDeque<String>()

    fun log(message: String) {
        val line = "${Instant.now()} [native] $message"
        synchronized(lines) {
            lines.addLast(line)
            while (lines.size > MAX_LINES) lines.removeFirst()
        }
    }

    fun all(): List<String> = synchronized(lines) { lines.toList() }

    fun clear() {
        synchronized(lines) { lines.clear() }
    }

    /** A value safe for the log: URLs lose their query string and everything is truncated. */
    fun safe(value: Any?): String = when (value) {
        null -> "null"
        is String -> stripUrl(value)
        else -> value.toString()
    }

    fun stripUrl(value: String): String {
        val withoutQuery = value.indexOf('?').let { cut ->
            if (cut >= 0) value.substring(0, cut) + "?…" else value
        }
        return if (withoutQuery.length > 200) withoutQuery.take(200) + "…" else withoutQuery
    }

    fun throwable(throwable: Throwable): String =
        generateSequence(throwable as Throwable?) { it.cause }
            .take(4)
            .joinToString(" <- ") { error ->
                val message = error.message?.let { ": ${stripUrl(it)}" } ?: ""
                "${error.javaClass.simpleName}$message"
            }
}
