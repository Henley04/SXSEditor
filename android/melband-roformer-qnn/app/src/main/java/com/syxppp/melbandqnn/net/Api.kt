package com.syxppp.melbandqnn.net

import com.syxppp.melbandqnn.Settings
import com.syxppp.melbandqnn.model.ShardInfo
import com.syxppp.melbandqnn.util.Logx
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class BatchUpload(val href: String?, val offset: Long, val rangeHeader: String?, val reused: Boolean)
data class UploadResult(val oid: String, val committed: Boolean)

object Api {
    private const val BASE = "https://www.modelscope.cn"
    private val JSON_TYPE = "application/json; charset=utf-8".toMediaType()

    val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .writeTimeout(120, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private fun builder(url: String): Request.Builder = Request.Builder()
        .url(url)
        .header("User-Agent", "MelBandQnn/1.0 (Android)")
        .header("Authorization", "Bearer ${Settings.token}")
        .header("Cookie", "m_session_id=${Settings.token}")

    suspend fun login(): String {
        val body = JSONObject().put("AccessToken", Settings.token).toString().toRequestBody(JSON_TYPE)
        val req = builder("$BASE/api/v1/login").post(body).build()
        client.newCall(req).await().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw IOException("login failed: ${resp.code} $text")
            val json = JSONObject(text)
            if (json.optInt("Code") != 200) throw IOException("login failed: $text")
            return json.getJSONObject("Data").optString("Username", "?")
        }
    }

    suspend fun listShards(): List<ShardInfo> {
        val url = "$BASE/api/v1/datasets/${Settings.sourceRepo}/repo/tree?Revision=${Settings.branch}&Root=/data&Recursive=false&PageSize=500"
        val req = builder(url).get().build()
        client.newCall(req).await().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw IOException("list shards failed: ${resp.code} $text")
            val json = JSONObject(text)
            if (json.optInt("Code") != 200) throw IOException("list shards failed: $text")
            val files = json.getJSONObject("Data").getJSONArray("Files")
            val out = ArrayList<ShardInfo>()
            for (i in 0 until files.length()) {
                val f = files.getJSONObject(i)
                val path = f.optString("Path")
                val name = path.substringAfterLast('/')
                if (!name.startsWith("train-") || !name.endsWith(".tar")) continue
                val index = name.removePrefix("train-").removeSuffix(".tar").toIntOrNull() ?: continue
                out.add(ShardInfo(index, name, f.optLong("Size", 0)))
            }
            return out.sortedBy { it.index }
        }
    }

    suspend fun ensureDataset(repo: String) {
        val getReq = builder("$BASE/api/v1/datasets/$repo").get().build()
        client.newCall(getReq).await().use { resp ->
            val text = resp.body?.string().orEmpty()
            val ok = runCatching { JSONObject(text).optInt("Code") == 200 }.getOrDefault(false)
            if (ok) return
        }
        val parts = repo.split("/", limit = 2)
        val owner = parts.getOrElse(0) { "" }
        val name = parts.getOrElse(1) { "" }
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("Name", name)
            .addFormDataPart("ChineseName", "日语歌声人声分离结果")
            .addFormDataPart("Owner", owner)
            .addFormDataPart("License", "cc-by-nc-4.0")
            .addFormDataPart("Visibility", "5")
            .addFormDataPart("Description", "Vocal stems produced by Mel-Band RoFormer (QNN NPU)")
            .build()
        val req = builder("$BASE/api/v1/datasets").post(body).build()
        client.newCall(req).await().use { resp ->
            val text = resp.body?.string().orEmpty()
            Logx.i("Api", "create dataset $repo -> ${resp.code}")
            if (!resp.isSuccessful) throw IOException("create dataset failed: ${resp.code} $text")
            val json = JSONObject(text)
            if (json.optInt("Code") != 200) throw IOException("create dataset failed: $text")
        }
    }

    fun lfsBatchSync(repoType: String, repo: String, oid: String, size: Long): BatchUpload {
        val payload = JSONObject().put("operation", "upload")
            .put("objects", org.json.JSONArray().put(JSONObject().put("oid", oid).put("size", size)))
        val req = builder("$BASE/api/v1/repos/${repoType}s/$repo/info/lfs/objects/batch")
            .post(payload.toString().toRequestBody(JSON_TYPE)).build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw IOException("lfs batch failed: ${resp.code} $text")
            val json = JSONObject(text)
            if (json.optInt("Code") != 200) throw IOException("lfs batch failed: $text")
            val data = json.getJSONObject("Data")
            val reused = data.optJSONArray("reused-objects")?.length() ?: 0
            if (reused > 0) return BatchUpload(null, size, null, true)
            val obj = data.getJSONArray("objects").getJSONObject(0)
            val upload = obj.getJSONObject("actions").getJSONObject("upload")
            val header = upload.optJSONObject("upload_header")
            return BatchUpload(upload.getString("href"), upload.optLong("offset", 0), header?.optString("Range"), false)
        }
    }

    fun sendBlob(
        href: String,
        file: java.io.File,
        offset: Long,
        rangeHeader: String?,
        onProgress: (Long) -> Unit,
        onCall: (Call) -> Unit,
    ): Response {
        val size = file.length()
        val body = object : okhttp3.RequestBody() {
            override fun contentType() = "application/octet-stream".toMediaType()
            override fun contentLength(): Long = size - offset
            override fun writeTo(sink: okio.BufferedSink) {
                java.io.RandomAccessFile(file, "r").use { raf ->
                    raf.seek(offset)
                    val buf = ByteArray(256 * 1024)
                    var left = size - offset
                    var sent = offset
                    while (left > 0) {
                        val n = raf.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                        if (n < 0) break
                        sink.write(buf, 0, n)
                        left -= n
                        sent += n
                        onProgress(sent)
                    }
                }
            }
        }
        val b = builder(href).put(body)
        if (offset > 0) b.header("Range", rangeHeader ?: "bytes=$offset-")
        val call = client.newCall(b.build())
        onCall(call)
        return call.execute()
    }

    fun fileExistsSync(repoType: String, repo: String, pathInRepo: String): Boolean {
        val url = if (repoType == "dataset") {
            "$BASE/api/v1/datasets/$repo/repo/tree?Revision=${Settings.branch}&Root=/&Recursive=true&PageSize=500"
        } else {
            "$BASE/api/v1/models/$repo/repo/files?Revision=${Settings.branch}&Recursive=true"
        }
        return runCatching {
            client.newCall(builder(url).get().build()).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) return@use false
                val json = JSONObject(text)
                val files = json.optJSONObject("Data")?.optJSONArray("Files") ?: return@use false
                for (i in 0 until files.length()) {
                    if (files.getJSONObject(i).optString("Path") == pathInRepo) return@use true
                }
                false
            }
        }.getOrDefault(false)
    }

    fun commitSync(repoType: String, repo: String, pathInRepo: String, oid: String, size: Long): Boolean {
        val exists = fileExistsSync(repoType, repo, pathInRepo)
        val payload = JSONObject()
            .put("commit_message", "Add $pathInRepo")
            .put(
                "actions",
                org.json.JSONArray().put(
                    JSONObject()
                        .put("action", if (exists) "update" else "create")
                        .put("path", pathInRepo)
                        .put("type", "lfs")
                        .put("size", size)
                        .put("sha256", oid)
                        .put("content", "")
                        .put("encoding", "")
                )
            )
        val req = builder("$BASE/api/v1/repos/${repoType}s/$repo/commit/${Settings.branch}")
            .post(payload.toString().toRequestBody(JSON_TYPE)).build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw IOException("commit failed: ${resp.code} $text")
            val json = JSONObject(text)
            if (!json.optBoolean("Success", false)) throw IOException("commit failed: $text")
            return true
        }
    }
}

suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (cont.isActive) cont.resumeWithException(e)
        }

        override fun onResponse(call: Call, response: Response) {
            if (cont.isActive) cont.resume(response) else response.close()
        }
    })
    cont.invokeOnCancellation { runCatching { cancel() } }
}
