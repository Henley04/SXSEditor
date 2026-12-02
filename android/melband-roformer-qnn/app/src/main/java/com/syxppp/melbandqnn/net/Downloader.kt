package com.syxppp.melbandqnn.net

import com.syxppp.melbandqnn.Settings
import com.syxppp.melbandqnn.util.Logx
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

object Downloader {

    data class Result(val bytes: Long, val etag: String?, val complete: Boolean)

    /** Resumable HTTP range download. Returns when the file is complete or on error. */
    suspend fun download(
        url: String,
        dest: File,
        expectedSize: Long,
        knownEtag: String?,
        onProgress: (downloaded: Long, total: Long) -> Unit,
    ): Result {
        dest.parentFile?.mkdirs()
        var offset = dest.length()
        if (expectedSize > 0 && offset > expectedSize) {
            dest.delete()
            offset = 0
        }
        if (expectedSize > 0 && offset == expectedSize) {
            return Result(offset, knownEtag, true)
        }

        val reqBuilder = Request.Builder().url(url)
            .header("User-Agent", "MelBandQnn/1.0 (Android)")
        if (offset > 0) {
            reqBuilder.header("Range", "bytes=$offset-")
            if (!knownEtag.isNullOrBlank()) reqBuilder.header("If-Range", knownEtag)
        }
        val call = Api.client.newCall(reqBuilder.build())
        val ctx = currentCoroutineContext()
        val job = ctx[kotlinx.coroutines.Job]
        val handle = job?.invokeOnCompletion { runCatching { call.cancel() } }
        try {
            call.execute().use { resp ->
                if (resp.code == 416) {
                    if (expectedSize > 0 && dest.length() == expectedSize) {
                        return Result(dest.length(), knownEtag, true)
                    }
                    dest.delete()
                    throw IOException("range rejected (416), partial file discarded")
                }
                if (!resp.isSuccessful) {
                    throw IOException("http ${resp.code} for $url")
                }
                val etag = resp.header("ETag")?.trim('"') ?: knownEtag
                val body = resp.body ?: throw IOException("empty body")
                val append = resp.code == 206 && offset > 0
                val start = if (append) offset else 0L
                if (!append && dest.exists()) dest.delete()
                val total = expectedSize.takeIf { it > 0 } ?: (start + body.contentLength())
                val out = FileOutputStream(dest, append)
                val buf = ByteArray(256 * 1024)
                var written = start
                var lastReport = 0L
                out.use { fos ->
                    body.byteStream().use { input ->
                        while (true) {
                            ctx.ensureActive()
                            val n = input.read(buf)
                            if (n < 0) break
                            fos.write(buf, 0, n)
                            written += n
                            val now = System.currentTimeMillis()
                            if (now - lastReport > 300) {
                                lastReport = now
                                onProgress(written, total)
                            }
                        }
                        fos.flush()
                        fos.fd.sync()
                    }
                }
                onProgress(written, total)
                val complete = total <= 0 || written >= total
                return Result(written, etag, complete)
            }
        } finally {
            handle?.dispose()
        }
    }

    fun freeBytes(): Long {
        return runCatching {
            android.os.StatFs(Settings.dataRoot.path).availableBytes
        }.getOrDefault(Long.MAX_VALUE)
    }
}
