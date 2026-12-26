package com.smirel.loom

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import java.io.File

/** What the page's "add a file" opens: the phone's files, with the camera offered beside them. */
object Picker {
    private const val MAX_EDGE = 2560

    /** Where the camera was told to write; null when it was not offered. */
    private var photo: File? = null

    fun intent(context: Context): Intent {
        val files = Intent(Intent.ACTION_GET_CONTENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        val chooser = Intent.createChooser(files, "添加文件或照片")
        photo = null
        // The app declares the camera (for pairing), so Android wants it granted before another app is asked to shoot.
        if (ContextCompat.checkSelfPermission(context, android.Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            val folder = File(context.cacheDir, "capture").apply { mkdirs() }
            folder.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 24 * 60 * 60 * 1000L }?.forEach { it.delete() }
            val file = File(folder, "photo-${System.currentTimeMillis()}.jpg")
            photo = file
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.attachments", file)
            val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                .putExtra(MediaStore.EXTRA_OUTPUT, uri)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            camera.clipData = ClipData.newRawUri("", uri)
            chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera))
        }
        return chooser
    }

    fun result(context: Context, ok: Boolean, data: Intent?): Array<Uri> {
        val file = photo
        photo = null
        if (!ok) return emptyArray()
        val picked = data?.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } }
            ?: listOfNotNull(data?.data)
        // Some cameras echo the file they were given; either way it is the one to shrink.
        if (file != null && file.length() > 0) {
            shrink(file)
            return arrayOf(FileProvider.getUriForFile(context, "${context.packageName}.attachments", file))
        }
        return picked.toTypedArray()
    }

    /** A photo straight from this camera is larger than an attachment may be. Decoding applies its rotation. */
    private fun shrink(file: File) {
        runCatching {
            val bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(file)) { decoder, info, _ ->
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                val edge = maxOf(info.size.width, info.size.height)
                if (edge > MAX_EDGE) {
                    decoder.setTargetSize(info.size.width * MAX_EDGE / edge, info.size.height * MAX_EDGE / edge)
                }
            }
            file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }
            bitmap.recycle()
        }
    }
}
