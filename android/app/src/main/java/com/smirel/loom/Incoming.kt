package com.smirel.loom

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors

/**
 * What was asked of the app from outside: open a conversation (a tapped notification), or take what another app
 * shared. It waits here until the page asks, since on a cold start the page is not there yet. Sharing never sends
 * anything by itself: it lands in the message box of a new task, to be read and sent or thrown away.
 */
object Incoming {
    private const val MAX_FILES = 10
    private const val MAX_FILE_BYTES = 10 * 1024 * 1024
    private const val MAX_TEXT = 100_000
    const val THREAD = "com.smirel.loom.thread"
    const val FOLDER = "shared"

    private val worker = Executors.newSingleThreadExecutor()
    private var pending: JSONObject? = null

    @Synchronized
    fun take(): String = pending?.toString().orEmpty().also { pending = null }

    @Synchronized
    private fun keep(next: JSONObject) {
        pending = next
        Relay.emit(JSONObject().put("type", "incoming"))
    }

    fun accept(context: Context, intent: Intent?) {
        if (intent == null) return
        // Reopened from the recent apps list: the same intent again, already dealt with.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val thread = intent.getStringExtra(THREAD)
        if (!thread.isNullOrBlank()) {
            keep(JSONObject().put("threadId", thread.take(128)))
            return
        }
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return
        val app = context.applicationContext
        val text = listOfNotNull(intent.getStringExtra(Intent.EXTRA_SUBJECT), intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString())
            .filter { it.isNotBlank() }.distinct().joinToString("\n").take(MAX_TEXT)
        val uris = streams(intent)
        if (text.isEmpty() && uris.isEmpty()) return
        worker.execute {
            val folder = File(app.cacheDir, FOLDER)
            folder.deleteRecursively()
            val files = JSONArray()
            var skipped = (uris.size - MAX_FILES).coerceAtLeast(0)
            for (uri in uris.take(MAX_FILES)) {
                val file = runCatching { copy(app, uri, File(folder, UUID.randomUUID().toString())) }.getOrNull()
                if (file == null) {
                    skipped += 1
                    continue
                }
                files.put(
                    JSONObject()
                        .put("url", "/$FOLDER/${Uri.encode(file.parentFile!!.name)}/${Uri.encode(file.name)}")
                        .put("name", file.name)
                        .put("type", app.contentResolver.getType(uri).orEmpty()),
                )
            }
            keep(JSONObject().put("share", JSONObject().put("text", text).put("files", files).put("skipped", skipped)))
        }
    }

    @Suppress("DEPRECATION")
    private fun streams(intent: Intent): List<Uri> {
        val many = intent.action == Intent.ACTION_SEND_MULTIPLE
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (many) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else listOfNotNull(intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java))
        } else {
            if (many) intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
            else listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
        }
    }

    /**
     * Only content another app hands over. A file path, or our own provider, would let any app make Loom read its
     * own private files into a message.
     */
    private fun copy(context: Context, uri: Uri, into: File): File? {
        if (uri.scheme != "content" || uri.authority.orEmpty().startsWith(context.packageName)) return null
        var name = ""
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) name = cursor.getString(0).orEmpty()
        }
        name = name.substringAfterLast('/').substringAfterLast('\\').replace(Regex("[\\p{Cntrl}]"), "_").take(120)
        if (name.isBlank() || name == "." || name == "..") name = "shared"
        into.mkdirs()
        val target = File(into, name)
        var total = 0
        val input = context.contentResolver.openInputStream(uri) ?: return null
        input.use { source ->
            target.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val count = source.read(buffer)
                    if (count < 0) break
                    total += count
                    if (total > MAX_FILE_BYTES) break
                    output.write(buffer, 0, count)
                }
            }
        }
        if (total > MAX_FILE_BYTES) {
            into.deleteRecursively()
            return null
        }
        return target
    }
}
