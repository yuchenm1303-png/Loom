package com.smirel.loom

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * The app keeps itself up to date: it asks the server what the newest published APK is, fetches it, checks that it is
 * that file and is signed like this one, and hands it to the system's installer. Android installs nothing without the
 * person saying so, and refuses anything signed differently; the checks here only mean a bad file is never offered.
 */
object Updater {
    private const val PREFS = "loom_update"
    /** A check nobody asked for is not repeated sooner than this. */
    private const val CHECK_EVERY_MS = 60 * 1000L
    private const val TELL_EVERY_MS = 150L
    /** Closing the installer comes back to the app, which is not a reason to open it again at once. */
    private const val OFFER_AGAIN_MS = 60 * 1000L
    private var offeredAt = -OFFER_AGAIN_MS
    private const val APK_TYPE = "application/vnd.android.package-archive"

    private data class Release(
        val versionCode: Long,
        val versionName: String,
        val sha256: String,
        val size: Long,
        val notes: String,
        val url: String,
        val fallbackUrl: String,
        val web: JSONObject?,
    ) {
        fun json(): JSONObject = JSONObject()
            .put("versionCode", versionCode).put("versionName", versionName).put("sha256", sha256)
            .put("size", size).put("notes", notes).put("url", url).put("fallbackUrl", fallbackUrl).put("web", web)

        companion object {
            fun of(json: JSONObject) = Release(
                json.getLong("versionCode"),
                json.getString("versionName"),
                json.getString("sha256").lowercase(),
                json.getLong("size"),
                json.optString("notes"),
                json.getString("url"),
                json.optString("fallbackUrl"),
                json.optJSONObject("web"),
            )
        }
    }

    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private lateinit var app: Context

    @Volatile private var release: Release? = null
    /** idle, checking, latest, available, downloading, ready or failed. */
    @Volatile private var phase = "idle"
    @Volatile private var progress = 0
    @Volatile private var message = ""
    /** The person tapped install and was sent to allow it; the install carries on when they are back. */
    private var awaitingPermission = false

    private fun preferences() = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun folder() = File(app.cacheDir, "updates")
    private fun file(of: Release) = File(folder(), "loom-${of.versionCode}.apk")

    fun init(context: Context) {
        if (::app.isInitialized) return
        app = context.applicationContext
        Hot.init(app)
        val saved = runCatching { preferences().getString("release", null)?.let { Release.of(JSONObject(it)) } }.getOrNull()
        if (saved != null && saved.versionCode > BuildConfig.VERSION_CODE) {
            release = saved
            phase = if (file(saved).isFile) "ready" else "available"
        } else {
            preferences().edit().remove("release").apply()
            folder().listFiles()?.forEach { it.delete() }
            // The last check that got an answer found nothing newer. That still holds after a restart, when the
            // next check of its own is hours away.
            if (preferences().getLong("checkedAt", 0) > 0) phase = "latest"
        }
    }

    fun stateJson(): JSONObject = JSONObject()
        .put("phase", phase)
        .put("progress", progress)
        .put("message", message)
        .put("checkedAt", preferences().getLong("checkedAt", 0))
        .put("current", JSONObject().put("versionName", BuildConfig.VERSION_NAME).put("versionCode", BuildConfig.VERSION_CODE))
        .put("latest", release?.json() ?: JSONObject.NULL)
        .put("page", Hot.current())
        .put("pageReady", Hot.ready() != 0L)

    private fun tell(next: String = phase, words: String = "") {
        phase = next
        message = words
        Relay.emit(JSONObject().put("type", "update").put("update", stateJson()))
    }

    /** [asked]: the person tapped "check"; otherwise it is the app opening, which checks a few times a day. */
    fun check(context: Context, asked: Boolean) {
        init(context)
        worker.execute {
            if (!asked && System.currentTimeMillis() - preferences().getLong("checkedAt", 0) < CHECK_EVERY_MS) return@execute
            val before = phase
            if (asked) tell("checking")
            try {
                val found = read()
                preferences().edit().putLong("checkedAt", System.currentTimeMillis()).apply()
                val inPlace = found != null && Hot.fits(found.web)
                // Only the page moved: fetch it now, whatever the network, and let the page choose its moment.
                if (inPlace && found!!.versionCode > Hot.current() && !Hot.isBad(found.versionCode)) Hot.fetch(found.versionCode, found.web!!)
                if (found == null || inPlace || found.versionCode <= BuildConfig.VERSION_CODE) {
                    release = null
                    preferences().edit().remove("release").apply()
                    tell("latest")
                    return@execute
                }
                release = found
                preferences().edit().putString("release", found.json().toString()).apply()
                // On any network: being up to date is worth the few megabytes.
                if (file(found).isFile) tell("ready") else fetch()
            } catch (error: Exception) {
                // A check nobody asked for fails quietly; what was known stays known.
                if (asked) tell("failed", "检查更新失败，请稍后再试") else phase = before
            }
        }
    }

    private fun read(): Release? {
        val request = Request.Builder().url(BuildConfig.UPDATE_URL).header("Accept", "application/json").build()
        AccountApi.http.newCall(request).execute().use { response ->
            // Nothing has been published yet.
            if (response.code == 404) return null
            check(response.isSuccessful) { "HTTP ${response.code}" }
            return Release.of(JSONObject(response.body?.string().orEmpty()))
        }
    }

    fun download(context: Context) {
        init(context)
        worker.execute { fetch() }
    }

    /** Runs on the worker. */
    private fun fetch() {
        val wanted = release ?: return
        val target = file(wanted)
        if (target.isFile) return tell("ready")
        folder().mkdirs()
        folder().listFiles()?.forEach { it.delete() }
        progress = 0
        tell("downloading")
        val partial = File(folder(), "${target.name}.part")
        var failure = "下载失败，请检查网络后重试"
        for (address in listOf(wanted.url, wanted.fallbackUrl).filter { it.startsWith("https://") || (BuildConfig.QA && it.startsWith("http://")) }) {
            try {
                save(address, wanted, partial)
                val wrong = wrongWith(partial, wanted)
                if (wrong != null) {
                    failure = wrong
                    partial.delete()
                    continue
                }
                check(partial.renameTo(target)) { "rename" }
                tell("ready")
                offer(wanted)
                return
            } catch (_: Exception) {
                partial.delete()
            }
        }
        tell("failed", failure)
    }

    /** An install cannot be silent: the installer is brought up, or with the app away, a notification that leads to it. */
    private fun offer(wanted: Release) {
        if (!Relay.visible) return Notifier.available(app, wanted.versionName)
        if (SystemClock.elapsedRealtime() - offeredAt < OFFER_AGAIN_MS) return
        // Not yet allowed to install: that page of the settings is opened unasked only once for each version.
        if (!app.packageManager.canRequestPackageInstalls()) {
            if (preferences().getLong("offered", 0) == wanted.versionCode) return
            preferences().edit().putLong("offered", wanted.versionCode).apply()
        }
        offeredAt = SystemClock.elapsedRealtime()
        install(app)
    }

    /** The app was opened: an update already downloaded is put forward again. */
    fun opened(context: Context) {
        init(context)
        worker.execute {
            val wanted = release ?: return@execute
            if (file(wanted).isFile) offer(wanted)
        }
    }

    private fun save(address: String, wanted: Release, into: File) {
        AccountApi.http.newCall(Request.Builder().url(address).build()).execute().use { response ->
            check(response.isSuccessful) { "HTTP ${response.code}" }
            val body = checkNotNull(response.body)
            var received = 0L
            var told = 0L
            into.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                val input = body.byteStream()
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    received += count
                    check(received <= wanted.size) { "too large" }
                    output.write(buffer, 0, count)
                    val now = SystemClock.elapsedRealtime()
                    val percent = (received * 100 / wanted.size).toInt()
                    if (percent != progress && now - told >= TELL_EVERY_MS) {
                        told = now
                        progress = percent
                        tell("downloading")
                    }
                }
            }
            check(received == wanted.size) { "short" }
        }
    }

    private fun wrongWith(apk: File, wanted: Release): String? {
        val digest = MessageDigest.getInstance("SHA-256")
        apk.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        if (digest.digest().joinToString("") { "%02x".format(it) } != wanted.sha256) return "下载的文件不完整，请重试"
        val packages = app.packageManager
        val incoming = packages.getPackageArchiveInfo(apk.path, SIGNERS) ?: return "下载的不是可安装的文件"
        if (incoming.packageName != app.packageName || incoming.longVersionCode != wanted.versionCode) return "下载的不是这个版本的 Loom"
        val ours = signers(packages.getPackageInfo(app.packageName, SIGNERS))
        val theirs = signers(incoming)
        // Some systems tell nothing about a file that is not installed yet; the installer checks it in any case.
        return if (theirs.isNotEmpty() && theirs != ours) "新版本的签名和已安装的不一致，没有安装" else null
    }

    @Suppress("DEPRECATION")
    private const val SIGNERS = PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES

    @Suppress("DEPRECATION")
    private fun signers(info: PackageInfo): Set<String> =
        (info.signingInfo?.apkContentsSigners ?: info.signatures).orEmpty().map { it.toCharsString() }.toSet()

    /** Opens the system's installer, after the person has once allowed Loom to ask for that. */
    fun install(context: Context) {
        init(context)
        main.post {
            val wanted = release ?: return@post
            val apk = file(wanted)
            if (!apk.isFile) {
                download(context)
                return@post
            }
            try {
                if (!context.packageManager.canRequestPackageInstalls()) {
                    awaitingPermission = true
                    tell("ready", "请在打开的页面里允许 Loom 安装应用，回来后会继续安装")
                    context.startActivity(
                        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                    return@post
                }
                awaitingPermission = false
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.attachments", apk)
                context.startActivity(
                    Intent(Intent.ACTION_VIEW).setDataAndType(uri, APK_TYPE)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
                )
                tell("ready")
            } catch (_: Exception) {
                tell("ready", "打不开系统安装器。华为手机请先在设置里关闭“纯净模式”再试")
            }
        }
    }

    /** Back from the settings page that allows installing. */
    fun resume(context: Context) {
        init(context)
        if (awaitingPermission && context.packageManager.canRequestPackageInstalls()) install(context)
    }
}
