package com.smirel.loom

import android.content.Context
import android.content.pm.PackageManager
import android.util.Base64
import android.webkit.MimeTypeMap
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.security.Signature
import java.security.cert.CertificateFactory
import java.util.zip.ZipInputStream

/**
 * A newer page without a newer app. Most changes are in the page, and the page is files: they are fetched, checked to be
 * signed with the key this app is signed with, and served in place of the ones in the APK. Only a change to the Android
 * shell itself needs an install. A new page that never says it is up is dropped, and the one before it is served.
 */
object Hot {
    private const val PREFS = "loom_web"
    private const val MAX_BYTES = 60L * 1024 * 1024
    private lateinit var app: Context

    private fun preferences() = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun root() = File(app.filesDir, "web")
    private fun number(name: String) = preferences().getLong(name, 0)
    private fun set(name: String, value: Long) = preferences().edit().putLong(name, value).commit()

    private var started = false

    fun init(context: Context) {
        app = context.applicationContext
    }

    /**
     * Once a process, before the first page is loaded: what was fetched earlier starts being served. Not from [init]:
     * the service starts the app with no page, and a page put on trial then could never say it came up.
     */
    fun startPage() {
        if (started) return
        started = true
        // Still on trial from last time: that page never came up.
        if (number("trying") != 0L) reject()
        if (ready() != 0L) apply()
        if (number("active") <= BuildConfig.VERSION_CODE || !folder(number("active")).isDirectory) set("active", 0)
        root().listFiles()?.filter { it.name != number("active").toString() }?.forEach { it.deleteRecursively() }
    }

    private fun folder(code: Long) = File(root(), code.toString())

    /** The version of the page being served. */
    fun current(): Long = number("active").takeIf { it > 0 } ?: BuildConfig.VERSION_CODE.toLong()

    /** A fetched page waiting to be shown, or 0. */
    fun ready(): Long = number("ready").takeIf { it > current() && folder(it).isDirectory } ?: 0

    fun isBad(code: Long): Boolean = preferences().getStringSet("bad", emptySet())!!.contains(code.toString())

    /** Serve the waiting page from the next load on. It is on trial until [confirm]. */
    fun apply(): Boolean {
        val code = ready()
        if (code == 0L) return false
        set("active", code)
        set("trying", code)
        set("ready", 0)
        return true
    }

    fun onTrial(): Boolean = number("trying") != 0L

    fun confirm() {
        set("trying", 0)
    }

    fun reject() {
        val code = number("trying")
        if (code == 0L) return
        val bad = preferences().getStringSet("bad", emptySet())!! + code.toString()
        preferences().edit().putStringSet("bad", bad).commit()
        set("active", 0)
        set("trying", 0)
    }

    /** Whether this release's page can be shown by this app without installing it. */
    fun fits(web: JSONObject?): Boolean = web != null && BuildConfig.SHELL != "local" && web.optString("shell") == BuildConfig.SHELL

    /** Blocks; true when the page is there and waiting. */
    fun fetch(code: Long, web: JSONObject): Boolean {
        if (number("ready") == code && folder(code).isDirectory) return true
        val size = web.getLong("size")
        if (size !in 1..MAX_BYTES) return false
        val digest = web.getString("sha256").lowercase()
        if (!signedByUs("loom-web\n$code\n${web.getString("shell")}\n$digest", web.getString("signature"))) return false
        root().mkdirs()
        val zip = File(app.cacheDir, "page-$code.zip")
        try {
            val addresses = listOf(web.optString("url"), web.optString("fallbackUrl"))
                .filter { it.startsWith("https://") || (BuildConfig.QA && it.startsWith("http://")) }
            if (addresses.none { download(it, zip, size) && hash(zip) == digest }) return false
            val partial = File(root(), "$code.part")
            partial.deleteRecursively()
            unzip(zip, partial)
            if (!File(partial, "mobile.html").isFile) return false
            folder(code).deleteRecursively()
            if (!partial.renameTo(folder(code))) return false
            set("ready", code)
            return true
        } finally {
            zip.delete()
        }
    }

    private fun download(address: String, into: File, size: Long): Boolean = runCatching {
        AccountApi.http.newCall(Request.Builder().url(address).build()).execute().use { response ->
            check(response.isSuccessful)
            val input = checkNotNull(response.body).byteStream()
            into.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                var received = 0L
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    received += count
                    check(received <= size)
                    output.write(buffer, 0, count)
                }
                check(received == size)
            }
        }
    }.isSuccess

    private fun hash(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    /** The page talks to the phone's own functions, so only the holder of the app's signing key may replace it. */
    @Suppress("DEPRECATION")
    private fun signedByUs(payload: String, signature: String): Boolean = runCatching {
        val info = app.packageManager.getPackageInfo(app.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        val certificate = checkNotNull(info.signingInfo).apkContentsSigners[0].toByteArray()
        val key = CertificateFactory.getInstance("X.509").generateCertificate(certificate.inputStream()).publicKey
        val verifier = Signature.getInstance(if (key.algorithm == "EC") "SHA256withECDSA" else "SHA256withRSA")
        verifier.initVerify(key)
        verifier.update(payload.toByteArray())
        verifier.verify(Base64.decode(signature, Base64.DEFAULT))
    }.getOrDefault(false)

    private fun unzip(zip: File, into: File) {
        val base = into.canonicalPath + File.separator
        var total = 0L
        ZipInputStream(zip.inputStream()).use { input ->
            while (true) {
                val entry = input.nextEntry ?: break
                if (entry.isDirectory) continue
                val target = File(into, entry.name)
                check(target.canonicalPath.startsWith(base)) { "outside" }
                target.parentFile!!.mkdirs()
                target.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        total += count
                        check(total <= MAX_BYTES) { "too large" }
                        output.write(buffer, 0, count)
                    }
                }
            }
        }
    }

    /** The APK's assets, with the fetched page laid over the `web` folder. */
    class Pages(context: Context) : WebViewAssetLoader.PathHandler {
        private val bundled = WebViewAssetLoader.AssetsPathHandler(context)

        override fun handle(path: String): WebResourceResponse? {
            val active = number("active")
            if (active > 0 && path.startsWith("web/")) {
                val folder = folder(active)
                val file = File(folder, path.removePrefix("web/"))
                if (file.isFile && file.canonicalPath.startsWith(folder.canonicalPath + File.separator)) {
                    return WebResourceResponse(mime(file.extension), null, FileInputStream(file))
                }
            }
            return bundled.handle(path)
        }

        private fun mime(extension: String): String = when (extension.lowercase()) {
            "js", "mjs" -> "text/javascript"
            "css" -> "text/css"
            "html" -> "text/html"
            "json" -> "application/json"
            "svg" -> "image/svg+xml"
            "woff2" -> "font/woff2"
            "wasm" -> "application/wasm"
            else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension.lowercase()) ?: "application/octet-stream"
        }
    }
}
