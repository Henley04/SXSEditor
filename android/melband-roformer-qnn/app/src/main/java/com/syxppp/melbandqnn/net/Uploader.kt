package com.syxppp.melbandqnn.net

import com.syxppp.melbandqnn.Settings
import com.syxppp.melbandqnn.util.Logx
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import okhttp3.Call
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicReference

object Uploader {

    fun sha256(file: File, onProgress: (Long) -> Unit = {}): String {
        val md = MessageDigest.getInstance("SHA-256")
        RandomAccessFile(file, "r").use { raf ->
            val buf = ByteArray(1024 * 1024)
            var done = 0L
            while (true) {
                val n = raf.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
                done += n
                onProgress(done)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /**
     * Uploads one tar and commits it to [repo].  The server-reported offset makes this
     * resumable: every retry asks ModelScope where to continue from.
     */
    suspend fun upload(
        file: File,
        repo: String,
        pathInRepo: String,
        knownOid: String?,
        onHashProgress: (Long) -> Unit,
        onProgress: (uploaded: Long, total: Long) -> Unit,
        onOid: (String) -> Unit,
    ): UploadResult {
        val size = file.length()
        val oid = knownOid ?: sha256(file, onHashProgress).also(onOid)
        val ctx = currentCoroutineContext()

        var lastError: Exception? = null
        repeat(3) { attempt ->
            ctx.ensureActive()
            try {
                val batch = Api.lfsBatchSync("dataset", repo, oid, size)
                if (batch.reused) {
                    Api.commitSync("dataset", repo, pathInRepo, oid, size)
                    onProgress(size, size)
                    return UploadResult(oid, true)
                }
                val href = batch.href ?: run {
                    Api.commitSync("dataset", repo, pathInRepo, oid, size)
                    onProgress(size, size)
                    return UploadResult(oid, true)
                }
                val offset = batch.offset.coerceIn(0, size)
                if (offset >= size) {
                    Api.commitSync("dataset", repo, pathInRepo, oid, size)
                    onProgress(size, size)
                    return UploadResult(oid, true)
                }
                Logx.i("Upload", "$pathInRepo attempt ${attempt + 1} from offset $offset/${size}")
                val holder = AtomicReference<Call?>()
                val job = ctx[Job]
                val handle = job?.invokeOnCompletion { runCatching { holder.get()?.cancel() } }
                try {
                    Api.sendBlob(
                        href = href,
                        file = file,
                        offset = offset,
                        rangeHeader = batch.rangeHeader,
                        onProgress = { sent -> onProgress(sent, size) },
                        onCall = { holder.set(it) },
                    ).use { resp ->
                        val text = resp.body?.string().orEmpty()
                        if (!resp.isSuccessful) throw IOException("blob put failed: ${resp.code} $text")
                        val json = org.json.JSONObject(text)
                        if (json.optInt("Code") != 200) throw IOException("blob put failed: $text")
                    }
                } finally {
                    handle?.dispose()
                }
                Api.commitSync("dataset", repo, pathInRepo, oid, size)
                onProgress(size, size)
                return UploadResult(oid, true)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                lastError = e
                Logx.e("Upload", "attempt ${attempt + 1} failed for $pathInRepo", e)
                if (attempt < 2) kotlinx.coroutines.delay(2000L * (attempt + 1))
            }
        }
        throw lastError ?: IOException("upload failed")
    }
}
