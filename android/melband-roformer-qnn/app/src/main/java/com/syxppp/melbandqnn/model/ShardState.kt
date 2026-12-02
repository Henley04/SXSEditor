package com.syxppp.melbandqnn.model

import org.json.JSONObject
import java.io.File

enum class Phase { NEW, DOWNLOADED, INFERRED, DONE }

data class ShardInfo(val index: Int, val name: String, val sizeBytes: Long)

data class ShardState(
    val index: Int,
    val name: String,
    val sizeBytes: Long,
    val phase: Phase = Phase.NEW,
    val downloadEtag: String? = null,
    val inferInputOffset: Long = 0,
    val inferOutputOffset: Long = 0,
    val tracksDone: Int = 0,
    val tracksTotal: Int = 0,
    val failedTracks: Int = 0,
    val uploadOid: String? = null,
    val uploadOffset: Long = 0,
    val uploaded: Boolean = false,
    val lastError: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("index", index)
        put("name", name)
        put("size", sizeBytes)
        put("phase", phase.name)
        put("etag", downloadEtag ?: "")
        put("inferIn", inferInputOffset)
        put("inferOut", inferOutputOffset)
        put("tracksDone", tracksDone)
        put("tracksTotal", tracksTotal)
        put("failedTracks", failedTracks)
        put("uploadOid", uploadOid ?: "")
        put("uploadOffset", uploadOffset)
        put("uploaded", uploaded)
        put("error", lastError ?: "")
    }

    companion object {
        fun fromJson(o: JSONObject): ShardState = ShardState(
            index = o.getInt("index"),
            name = o.getString("name"),
            sizeBytes = o.optLong("size", 0),
            phase = runCatching { Phase.valueOf(o.optString("phase", "NEW")) }.getOrDefault(Phase.NEW),
            downloadEtag = o.optString("etag").ifBlank { null },
            inferInputOffset = o.optLong("inferIn", 0),
            inferOutputOffset = o.optLong("inferOut", 0),
            tracksDone = o.optInt("tracksDone", 0),
            tracksTotal = o.optInt("tracksTotal", 0),
            failedTracks = o.optInt("failedTracks", 0),
            uploadOid = o.optString("uploadOid").ifBlank { null },
            uploadOffset = o.optLong("uploadOffset", 0),
            uploaded = o.optBoolean("uploaded", false),
            lastError = o.optString("error").ifBlank { null },
        )
    }
}

data class Manifest(val shards: List<ShardInfo>)

class ShardStore(private val stateDir: File, private val inDir: File, private val outDir: File) {

    fun inputFile(index: Int) = File(inDir, nameFor(index))
    fun inputPartFile(index: Int) = File(inDir, nameFor(index) + ".part")
    fun outputFile(index: Int) = File(outDir, nameFor(index))
    fun outputPartFile(index: Int) = File(outDir, nameFor(index) + ".part")

    fun nameFor(index: Int): String = String.format("train-%04d.tar", index)

    fun loadManifest(): Manifest? {
        val f = File(stateDir, "manifest.json")
        if (!f.exists()) return null
        return runCatching {
            val o = JSONObject(f.readText())
            val arr = o.getJSONArray("shards")
            val list = ArrayList<ShardInfo>(arr.length())
            for (i in 0 until arr.length()) {
                val s = arr.getJSONObject(i)
                list.add(ShardInfo(s.getInt("index"), s.getString("name"), s.getLong("size")))
            }
            Manifest(list.sortedBy { it.index })
        }.getOrNull()
    }

    fun saveManifest(m: Manifest) {
        val arr = org.json.JSONArray()
        m.shards.forEach {
            arr.put(JSONObject().put("index", it.index).put("name", it.name).put("size", it.sizeBytes))
        }
        AtomicJson.write(File(stateDir, "manifest.json"), JSONObject().put("shards", arr))
    }

    @Synchronized
    fun load(info: ShardInfo): ShardState {
        val f = File(stateDir, "shard-${info.index}.json")
        var state = if (f.exists()) {
            runCatching { ShardState.fromJson(JSONObject(f.readText())) }.getOrNull()
        } else null
        if (state == null) {
            state = ShardState(info.index, info.name, info.sizeBytes)
        }
        // Reconcile with the files actually present on disk.
        val input = inputFile(info.index)
        val output = outputFile(info.index)
        var phase = state.phase
        if (input.exists() && phase == Phase.NEW) phase = Phase.DOWNLOADED
        if (output.exists()) {
            phase = if (state.uploaded) Phase.DONE else Phase.INFERRED
            // A completed output tar means the source tar is no longer needed.
            if (input.exists()) input.delete()
        }
        return state.copy(
            name = info.name,
            sizeBytes = info.sizeBytes,
            phase = phase,
        )
    }

    @Synchronized
    fun save(state: ShardState) {
        val f = File(stateDir, "shard-${state.index}.json")
        AtomicJson.write(f, state.toJson())
    }

    fun loadAll(manifest: Manifest): List<ShardState> = manifest.shards.map { load(it) }
}
