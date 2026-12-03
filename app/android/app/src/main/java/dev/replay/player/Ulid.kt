package dev.replay.player

import java.security.SecureRandom

/**
 * Minimal ULID generator (48 bit timestamp + 80 bit randomness, Crockford base32).
 * Sorting is not guaranteed for IDs created in the same millisecond, which is fine: the
 * records carry their own start time and the server only needs the id to be unique.
 */
object Ulid {
    private const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    private val random = SecureRandom()

    @Synchronized
    fun newId(): String {
        val chars = CharArray(26)
        var time = System.currentTimeMillis()
        for (i in 9 downTo 0) {
            chars[i] = ALPHABET[(time and 0x1F).toInt()]
            time = time ushr 5
        }
        for (i in 10 until 26) {
            chars[i] = ALPHABET[random.nextInt(32)]
        }
        return String(chars)
    }
}
