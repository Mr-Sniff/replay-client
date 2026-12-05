package dev.replay.player

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * In-app updates through the user's Replay server.
 *
 * GET {server}/api/app/android returns the published build:
 * {"versionCode":312,"versionName":"0.312-a1b2c3d","sha256":"…","size":123456,
 *  "builtAt":"2026-12-05T20:00:00Z","url":"/app/android/replay-player.apk"}
 *
 * The APK is downloaded into cacheDir/updates, its SHA-256 is checked against the metadata, and
 * the system installer is opened through the existing ${applicationId}.fileprovider provider.
 * Android 8+ needs the "install unknown apps" permission; when it is missing the app opens the
 * per-app Settings screen, reports "needsPermission", and resumes the install on the next resume.
 */
object AppUpdater {
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 10_000
    private const val UPDATE_DIR = "updates"
    private const val UPDATE_FILE = "replay-player.apk"
    private const val PREFS = "app_update"
    private const val KEY_PENDING_INSTALL = "pending_install"

    data class Current(val versionCode: Long, val versionName: String)

    private data class Release(
        val versionCode: Long,
        val versionName: String,
        val size: Long,
        val sha256: String,
        val url: String,
        val notes: String?,
    )

    @Volatile
    private var pending: Release? = null

    fun current(context: Context): Current {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        @Suppress("DEPRECATION")
        val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            info.versionCode.toLong()
        }
        return Current(code, info.versionName ?: "")
    }

    /** GET /api/app/android and compare with the installed version. Stores the release for download. */
    fun check(context: Context, serverUrl: String): JSONObject {
        val current = current(context)
        val result = JSONObject()
            .put("available", false)
            .put(
                "current",
                JSONObject()
                    .put("versionCode", current.versionCode)
                    .put("versionName", current.versionName),
            )
        if (serverUrl.isBlank()) {
            result.put("reason", "no-server")
            return result
        }

        val meta = fetchRelease(serverUrl)
        if (meta == null) {
            pending = null
            result.put("reason", "unpublished")
            return result
        }
        val release = parseRelease(serverUrl, meta) ?: run {
            pending = null
            result.put("reason", "invalid")
            return result
        }
        if (release.versionCode <= current.versionCode) {
            pending = null
            return result
        }
        pending = release
        result.put("available", true)
        result.put(
            "latest",
            JSONObject()
                .put("versionCode", release.versionCode)
                .put("versionName", release.versionName)
                .put("size", release.size)
                .apply { release.notes?.let { put("notes", it) } },
        )
        return result
    }

    /**
     * Download and verify the release found by [check]. [onState] receives progress events:
     * {state: downloading|verifying|ready|error, progress, bytes, total, error?}.
     */
    fun download(context: Context, onState: (JSONObject) -> Unit) {
        val release = pending ?: throw IOException("Check for an update first")
        val dir = File(context.cacheDir, UPDATE_DIR).apply { mkdirs() }
        val target = File(dir, UPDATE_FILE)
        val part = File(dir, "$UPDATE_FILE.part")
        part.delete()

        onState(stateJson("downloading", progress = 0.0))
        var connection: HttpURLConnection? = null
        try {
            val conn = (URL(release.url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("Accept", "application/vnd.android.package-archive")
            }
            connection = conn
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("Download HTTP $code")
            val total = conn.contentLengthLong.takeIf { it > 0 } ?: release.size
            val digest = MessageDigest.getInstance("SHA-256")
            var bytes = 0L
            var lastEmit = 0L
            conn.inputStream.use { input ->
                FileOutputStream(part).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        bytes += read
                        val now = System.currentTimeMillis()
                        if (now - lastEmit >= 250) {
                            lastEmit = now
                            val progress = if (total > 0) bytes.toDouble() / total else 0.0
                            onState(
                                stateJson(
                                    "downloading",
                                    progress = progress.coerceIn(0.0, 1.0),
                                    bytes = bytes,
                                    total = total,
                                )
                            )
                        }
                    }
                }
            }

            onState(stateJson("verifying", progress = 1.0, bytes = bytes, total = total))
            val sha256 = digest.digest().joinToString("") { "%02x".format(it) }
            if (release.sha256.isNotBlank() && !sha256.equals(release.sha256, ignoreCase = true)) {
                throw IOException("Downloaded APK is corrupt (SHA-256 mismatch)")
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
            onState(stateJson("ready", progress = 1.0, bytes = target.length(), total = target.length()))
        } catch (e: Exception) {
            part.delete()
            onState(stateJson("error", error = e.message ?: "Could not download the update"))
            throw e
        } finally {
            runCatching { connection?.disconnect() }
        }
    }

    /**
     * Open the system installer. Returns "installing" or "needsPermission" (the app opened the
     * per-app unknown-sources screen; [resumePending] retries when the app comes back).
     */
    fun install(context: Context): String {
        val file = File(File(context.cacheDir, UPDATE_DIR), UPDATE_FILE)
        if (!file.exists() || file.length() == 0L) throw IOException("Download the update first")

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !context.packageManager.canRequestPackageInstalls()
        ) {
            setPendingInstall(context, true)
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            return "needsPermission"
        }

        launchInstaller(context, file)
        setPendingInstall(context, false)
        return "installing"
    }

    /** Called from the plugin on resume: finish an install interrupted by the permission screen. */
    fun resumePending(context: Context, onState: (JSONObject) -> Unit) {
        if (!isPendingInstall(context)) return
        val file = File(File(context.cacheDir, UPDATE_DIR), UPDATE_FILE)
        if (!file.exists() || file.length() == 0L) {
            setPendingInstall(context, false)
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !context.packageManager.canRequestPackageInstalls()
        ) {
            return
        }
        runCatching {
            launchInstaller(context, file)
            setPendingInstall(context, false)
            onState(stateJson("installing"))
        }
    }

    /* --------------------------------------------------------------------- */

    /** Null when the server has no published build (404). */
    private fun fetchRelease(serverUrl: String): JSONObject? {
        val connection = (URL("$serverUrl/api/app/android").openConnection() as HttpURLConnection)
            .apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("Accept", "application/json")
            }
        return try {
            val code = connection.responseCode
            if (code == 404) return null
            if (code !in 200..299) throw IOException("Update check HTTP $code")
            val text = connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            JSONObject(text)
        } finally {
            runCatching { connection.disconnect() }
        }
    }

    private fun parseRelease(serverUrl: String, meta: JSONObject): Release? {
        val code = meta.optLong("versionCode", 0L)
        if (code <= 0L) return null
        val relative = meta.optString("url", "/app/android/replay-player.apk")
        val url = when {
            relative.startsWith("http://") || relative.startsWith("https://") -> relative
            relative.startsWith("/") -> serverUrl + relative
            else -> "$serverUrl/$relative"
        }
        return Release(
            versionCode = code,
            versionName = meta.optString("versionName", "0.$code"),
            size = meta.optLong("size", 0L),
            sha256 = meta.optString("sha256", ""),
            url = url,
            notes = meta.optString("notes", "").takeIf { it.isNotBlank() },
        )
    }

    private fun launchInstaller(context: Context, file: File) {
        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            file,
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            // Some OEM installers only read the clip data.
            clipData = ClipData.newRawUri("Replay update", uri)
        }
        context.startActivity(intent)
    }

    private fun stateJson(
        state: String,
        progress: Double? = null,
        bytes: Long? = null,
        total: Long? = null,
        error: String? = null,
    ): JSONObject = JSONObject().apply {
        put("state", state)
        progress?.let { put("progress", it) }
        bytes?.let { put("bytes", it) }
        total?.let { put("total", it) }
        error?.let { put("error", it) }
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun isPendingInstall(context: Context): Boolean =
        prefs(context).getBoolean(KEY_PENDING_INSTALL, false)

    private fun setPendingInstall(context: Context, pendingValue: Boolean) {
        prefs(context).edit().putBoolean(KEY_PENDING_INSTALL, pendingValue).apply()
    }
}
