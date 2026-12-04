package dev.replay.player

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The playback session as it should come back after the app, the service or the phone was
 * restarted: the queue in timeline order (the TrackItem JSON exactly as the app sent it),
 * the play order (timeline indices, only meaningful with shuffle), the current timeline
 * index, the position, and the shuffle/repeat modes.
 *
 * Stream, cover and download URLs are stored too, but they carry the auth parameters that
 * were current when the item was queued. PlaybackService refreshes them from the current
 * config when it restores the session (and when configure() arrives later).
 */
data class PlaybackSession(
    val items: List<TrackItem>,
    val order: List<Int>,
    val index: Int,
    val positionMs: Long,
    val shuffle: Boolean,
    val repeat: String,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("items", JSONArray().apply { items.forEach { put(it.toJson()) } })
        put("order", JSONArray().apply { order.forEach { put(it) } })
        put("index", index)
        put("positionMs", positionMs)
        put("shuffle", shuffle)
        put("repeat", repeat)
    }

    companion object {
        fun fromJson(obj: JSONObject): PlaybackSession? {
            val itemsArray = obj.optJSONArray("items") ?: return null
            val items = ArrayList<TrackItem>(itemsArray.length())
            for (i in 0 until itemsArray.length()) {
                val item = itemsArray.optJSONObject(i) ?: continue
                val track = TrackItem.fromJson(item)
                if (track.id.isNotBlank()) items.add(track)
            }
            if (items.isEmpty()) return null

            val orderArray = obj.optJSONArray("order")
            val order = ArrayList<Int>()
            if (orderArray != null) {
                for (i in 0 until orderArray.length()) {
                    val value = orderArray.optInt(i, -1)
                    if (value in items.indices && value !in order) order.add(value)
                }
            }
            // A partially written or outdated order is not fatal: append the missing items so
            // the restored queue always contains every saved track exactly once.
            for (i in items.indices) if (i !in order) order.add(i)

            val index = obj.optInt("index", 0).coerceIn(0, items.lastIndex)
            return PlaybackSession(
                items = items,
                order = order,
                index = index,
                positionMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L),
                shuffle = obj.optBoolean("shuffle", false),
                repeat = obj.optString("repeat", "off"),
            )
        }
    }
}

/**
 * Small SharedPreferences JSON blob. The queue is rewritten at most every few hundred
 * milliseconds (PlaybackService debounces it) and always with apply(), except for the final
 * write when the service is going away.
 */
object PlaybackSessionStore {
    private const val PREFS = "replay_player_session"
    private const val KEY_SESSION = "session"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(context: Context): PlaybackSession? {
        val raw = prefs(context).getString(KEY_SESSION, null) ?: return null
        return runCatching { PlaybackSession.fromJson(JSONObject(raw)) }.getOrNull()
    }

    fun save(context: Context, session: PlaybackSession, sync: Boolean = false) {
        val editor = prefs(context).edit()
            .putString(KEY_SESSION, session.toJson().toString())
        if (sync) editor.commit() else editor.apply()
    }

    fun clear(context: Context, sync: Boolean = false) {
        val editor = prefs(context).edit().remove(KEY_SESSION)
        if (sync) editor.commit() else editor.apply()
    }
}
