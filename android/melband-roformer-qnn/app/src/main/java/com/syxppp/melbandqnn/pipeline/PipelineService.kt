package com.syxppp.melbandqnn.pipeline

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.syxppp.melbandqnn.R
import com.syxppp.melbandqnn.Settings
import com.syxppp.melbandqnn.audio.Mp3Decoder
import com.syxppp.melbandqnn.audio.Mp3Encoder
import com.syxppp.melbandqnn.inference.ModelSpec
import com.syxppp.melbandqnn.inference.OrtSeparator
import com.syxppp.melbandqnn.inference.VocalSeparator
import com.syxppp.melbandqnn.model.Manifest
import com.syxppp.melbandqnn.model.Phase
import com.syxppp.melbandqnn.model.ShardInfo
import com.syxppp.melbandqnn.model.ShardState
import com.syxppp.melbandqnn.model.ShardStore
import com.syxppp.melbandqnn.net.Api
import com.syxppp.melbandqnn.net.Downloader
import com.syxppp.melbandqnn.net.Uploader
import com.syxppp.melbandqnn.tar.TarReader
import com.syxppp.melbandqnn.tar.TarWriter
import com.syxppp.melbandqnn.util.Logx
import com.syxppp.melbandqnn.util.RateMeter
import com.syxppp.melbandqnn.util.TimeFmt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.util.Locale
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.min
import kotlin.math.roundToLong

class PipelineService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var store: ShardStore
    private var manifest: Manifest? = null
    private val states = LinkedHashMap<Int, ShardState>()
    private val lock = Any()

    private var downloadJob: Job? = null
    private var inferJob: Job? = null
    private var uploadJob: Job? = null
    private var modelJob: Job? = null
    private var tickJob: Job? = null

    private var separator: OrtSeparator? = null
    private var vocalSeparator: VocalSeparator? = null
    private var spec: ModelSpec? = null
    @Volatile private var separatorDirty = false

    private val dl = ProgressHolder()
    private val inf = ProgressHolder()
    private val up = ProgressHolder()
    private var modelProgress: Float? = null
    private var modelText = "模型未就绪"
    @Volatile private var datasetRepo: String? = null

    private class ProgressHolder {
        @Volatile var name: String? = null
        @Volatile var done: Long = 0
        @Volatile var total: Long = 0
        val meter = RateMeter()
        @Volatile var extra: String = ""
        @Volatile var error: String? = null
    }

    override fun onCreate() {
        super.onCreate()
        store = ShardStore(Settings.stateDir, Settings.inDir, Settings.outDir)
        manifest = store.loadManifest()
        manifest?.let { m -> m.shards.forEach { states[it.index] = store.load(it) } }
        createChannel()
        if (manifest == null) {
            scope.launch { refreshManifest() }
        }
        refreshUi()
        tickJob = scope.launch {
            while (isActive) {
                delay(1000)
                refreshUi()
                updateNotification()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIF_ID, buildNotification())
        when (intent?.action) {
            ACTION_STAGE -> {
                val stage = intent.getStringExtra(EXTRA_STAGE)
                val enabled = intent.getBooleanExtra(EXTRA_ENABLED, false)
                setStage(stage, enabled)
            }
            ACTION_ALL -> {
                val enabled = intent.getBooleanExtra(EXTRA_ENABLED, false)
                Settings.stageDownloadEnabled = enabled
                Settings.stageInferenceEnabled = enabled
                Settings.stageUploadEnabled = enabled
                applyStages()
            }
            ACTION_MODEL_DOWNLOAD -> downloadModel()
            ACTION_MODEL_IMPORT -> {
                val uri = intent.getStringExtra(EXTRA_URI)
                if (uri != null) importModel(Uri.parse(uri))
            }
            ACTION_SELFTEST -> selfTest()
            ACTION_REFRESH -> {
                separatorDirty = true
                datasetRepo = null
                modelProgress = null
                modelText = "模型未就绪"
                applyStages()
            }
            else -> applyStages()
        }
        refreshUi()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        scope.cancel()
        // Do not tear down the native session here: a chunk may still be running
        // on a worker thread. The process owns it and will reclaim it on exit.
        super.onDestroy()
    }

    private fun setStage(stage: String?, enabled: Boolean) {
        when (stage) {
            STAGE_DOWNLOAD -> Settings.stageDownloadEnabled = enabled
            STAGE_INFERENCE -> Settings.stageInferenceEnabled = enabled
            STAGE_UPLOAD -> Settings.stageUploadEnabled = enabled
        }
        applyStages()
    }

    private fun applyStages() {
        if (Settings.stageDownloadEnabled) startDownloadLoop() else downloadJob?.cancel()
        if (Settings.stageInferenceEnabled) startInferLoop() else inferJob?.cancel()
        if (Settings.stageUploadEnabled) startUploadLoop() else uploadJob?.cancel()
        refreshUi()
    }

    private fun startDownloadLoop() {
        if (downloadJob?.isActive == true) return
        downloadJob = scope.launch { downloadLoop() }
    }

    private fun startInferLoop() {
        if (inferJob?.isActive == true) return
        inferJob = scope.launch { inferLoop() }
    }

    private fun startUploadLoop() {
        if (uploadJob?.isActive == true) return
        uploadJob = scope.launch { uploadLoop() }
    }

    private suspend fun refreshManifest() {
        while (currentCoroutineContext().isActive) {
            try {
                Logx.i("Api", "login ...")
                val user = Api.login()
                Logx.i("Api", "logged in as $user, listing shards ...")
                val shards = Api.listShards()
                if (shards.isEmpty()) throw IllegalStateException("no tar shards found")
                val m = Manifest(shards)
                store.saveManifest(m)
                manifest = m
                synchronized(lock) { shards.forEach { states.putIfAbsent(it.index, store.load(it)) } }
                Logx.i("Api", "manifest: ${shards.size} shards, ${TimeFmt.bytes(shards.sumOf { it.sizeBytes })}")
                return
            } catch (e: Exception) {
                Logx.e("Api", "manifest failed", e)
                delay(5000)
            }
        }
    }

    private fun state(index: Int): ShardState? = synchronized(lock) { states[index] }

    private fun updateState(s: ShardState) {
        synchronized(lock) {
            states[s.index] = s
            store.save(s)
        }
    }

    private fun allStates(): List<ShardState> = synchronized(lock) { states.values.sortedBy { it.index } }

    // ---------------------------------------------------------------- download

    private suspend fun downloadLoop() {
        while (currentCoroutineContext().isActive && Settings.stageDownloadEnabled) {
            val m = manifest
            if (m == null) {
                delay(1500)
                continue
            }
            val pending = allStates().count {
                it.phase == Phase.DOWNLOADED && store.outputFile(it.index).let { o -> !o.exists() }
            } + allStates().count { store.outputPartFile(it.index).exists() }
            if (pending >= Settings.downloadAhead) {
                delay(2000)
                continue
            }
            val next = m.shards.firstOrNull { s ->
                val st = state(s.index)
                (st == null || st.phase == Phase.NEW) &&
                    !store.inputFile(s.index).exists()
            }
            if (next == null) {
                dl.extra = "全部已下载"
                delay(2000)
                continue
            }
            try {
                downloadShard(next)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                dl.error = e.message
                Logx.e("Download", "shard ${next.name} failed", e)
                delay(5000)
            }
        }
        dl.name = null
        refreshUi()
    }

    private suspend fun downloadShard(info: ShardInfo) {
        val st = state(info.index) ?: ShardState(info.index, info.name, info.sizeBytes)
        val part = store.inputPartFile(info.index)
        val need = (info.sizeBytes - part.length()).coerceAtLeast(0)
        if (Downloader.freeBytes() < need + 300L * 1024 * 1024) {
            dl.error = "存储空间不足，下载已暂停"
            Settings.stageDownloadEnabled = false
            throw IllegalStateException("not enough disk space")
        }
        dl.error = null
        dl.name = info.name
        dl.total = info.sizeBytes
        dl.done = part.length()
        dl.meter.reset(part.length())
        Logx.i("Download", "start ${info.name} from ${TimeFmt.bytes(part.length())}")
        val result = Downloader.download(
            url = Settings.datasetUrl("data/${info.name}"),
            dest = part,
            expectedSize = info.sizeBytes,
            knownEtag = st.downloadEtag,
        ) { done, total ->
            dl.done = done
            dl.total = total
            dl.meter.update(done)
        }
        if (result.complete) {
            val dest = store.inputFile(info.index)
            if (dest.exists()) dest.delete()
            if (!part.renameTo(dest)) {
                part.copyTo(dest, overwrite = true)
                part.delete()
            }
            updateState(st.copy(phase = Phase.DOWNLOADED, downloadEtag = result.etag, lastError = null))
            Logx.i("Download", "done ${info.name} (${TimeFmt.bytes(result.bytes)})")
        }
    }

    // --------------------------------------------------------------- inference

    private suspend fun inferLoop() {
        while (currentCoroutineContext().isActive && Settings.stageInferenceEnabled) {
            if (manifest == null) {
                delay(1500)
                continue
            }
            val waitingUpload = allStates().count { it.phase == Phase.INFERRED }
            if (waitingUpload >= Settings.uploadAhead) {
                delay(2000)
                continue
            }
            val next = allStates().firstOrNull {
                (it.phase == Phase.DOWNLOADED) &&
                    store.inputFile(it.index).exists() &&
                    !store.outputFile(it.index).exists()
            }
            if (next == null) {
                inf.extra = "等待下载完成"
                delay(2000)
                continue
            }
            try {
                inferShard(next)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                inf.error = e.message
                Logx.e("Infer", "shard ${next.name} failed", e)
                delay(5000)
            }
        }
        inf.name = null
        refreshUi()
    }

    private fun closeSeparator() {
        runCatching { separator?.close() }
        separator = null
        vocalSeparator = null
    }

    private fun ensureSeparator(): VocalSeparator {
        if (separatorDirty) {
            closeSeparator()
            separatorDirty = false
            spec = null
        }
        if (vocalSeparator != null) return vocalSeparator!!
        val model = Settings.modelPath
        if (!model.exists() || model.length() < 100L * 1024 * 1024) {
            throw IllegalStateException("模型未下载")
        }
        val sp = spec ?: ModelSpec.load(this).also { spec = it }
        val sep = OrtSeparator(
            model,
            sp,
            Settings.useNpu,
            File(Settings.dataRoot, "models"),
            applicationInfo.nativeLibraryDir,
        )
        separator = sep
        vocalSeparator = VocalSeparator(sep, sp)
        Logx.i("Infer", "backend=${sep.backend}")
        return vocalSeparator!!
    }

    private fun countTracks(file: File): Int {
        var n = 0
        RandomAccessFile(file, "r").use { raf ->
            val reader = TarReader(raf)
            while (true) {
                val e = reader.nextEntry() ?: break
                if (e.name.endsWith(".mp3")) n++
                reader.skipEntry(e)
            }
        }
        return n
    }

    private suspend fun inferShard(st: ShardState) {
        val index = st.index
        val input = store.inputFile(index)
        val outPart = store.outputPartFile(index)
        val output = store.outputFile(index)
        require(input.exists()) { "missing input tar" }
        val worker = ensureSeparator()
        val totalTracks = if (st.tracksTotal > 0) st.tracksTotal else countTracks(input)
        var inOffset = st.inferInputOffset.coerceIn(0, input.length())
        var outOffset = st.inferOutputOffset.coerceIn(0, outPart.length().coerceAtLeast(0))
        if (outPart.length() < st.inferOutputOffset) {
            // The partial output disappeared: redo the shard from the beginning.
            inOffset = 0
            outOffset = 0
        }
        if (outPart.exists() && outPart.length() > outOffset) {
            RandomAccessFile(outPart, "rw").use { it.setLength(outOffset) }
        }
        inf.name = st.name
        inf.total = input.length()
        inf.done = inOffset
        inf.error = null
        inf.extra = "${st.tracksDone}/$totalTracks 首"
        inf.meter.reset(0)
        var audioFrames = 0L
        val audioMeter = RateMeter()
        audioMeter.reset(0)
        var failed = st.failedTracks

        val jsonHolder = AtomicReference<Pair<String, ByteArray>?>(null)
        val raf = RandomAccessFile(input, "r")
        val reader = TarReader(raf)
        reader.seek(inOffset)
        val fos = FileOutputStream(outPart, true)
        val writer = TarWriter(fos, outOffset)
        var track = st.tracksDone
        try {
            while (true) {
                currentCoroutineContext().ensureActive()
                val entry = reader.nextEntry() ?: break
                val nextOffset = entry.dataOffset + com.syxppp.melbandqnn.tar.TarReader.align512(entry.size)
                if (entry.name.endsWith(".json") && entry.size <= 1024 * 1024) {
                    jsonHolder.set(entry.name to reader.readEntryBytes(entry))
                    reader.seek(nextOffset)
                    continue
                }
                if (!entry.name.endsWith(".mp3")) {
                    reader.seek(nextOffset)
                    continue
                }

                inf.extra = "${track + 1}/$totalTracks 首"
                val base = File(Settings.tmpDir, "s${index}_t$track")
                val mp3 = File(base.path + ".mp3")
                val pcm = File(base.path + ".pcm")
                val vocals = File(base.path + ".vocals.pcm")
                val outMp3 = File(base.path + ".out.mp3")
                try {
                    FileOutputStream(mp3).use { o -> reader.copyEntryTo(entry, o) }
                    var ok = false
                    try {
                        val info = Mp3Decoder.decodeToPcm16(mp3, pcm)
                        val baseFrames = audioFrames
                        worker.separate(pcm, vocals, info) { processed ->
                            val total = baseFrames + processed
                            audioMeter.update(total)
                            inf.extra = "${track + 1}/$totalTracks 首 · ×" +
                                String.format(Locale.US, "%.2f", audioMeter.rate() / 44100.0) + " 实时"
                        }
                        audioFrames += info.frames
                        Mp3Encoder.encode(vocals, outMp3)
                        ok = outMp3.length() > 0
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        failed++
                        Logx.e("Infer", "track ${entry.name} failed, passthrough", e)
                        outMp3.delete()
                        mp3.copyTo(outMp3, overwrite = true)
                        ok = outMp3.length() > 0
                    }
                    require(ok) { "empty output track" }

                    val json = jsonHolder.getAndSet(null)
                    if (json != null) writer.addBytes(json.first, json.second)
                    writer.addEntry(entry.name, outMp3.length()) { o ->
                        mp3OutCopy(outMp3, o)
                    }
                    fos.flush()
                    fos.fd.sync()
                    track++
                    val newState = st.copy(
                        phase = Phase.DOWNLOADED,
                        inferInputOffset = nextOffset,
                        inferOutputOffset = writer.bytesWritten,
                        tracksDone = track,
                        tracksTotal = totalTracks,
                        failedTracks = failed,
                        lastError = null,
                    )
                    updateState(newState)
                    reader.seek(nextOffset)
                    inf.done = nextOffset
                    inf.meter.update(nextOffset)
                    inf.extra = "$track/$totalTracks 首"
                    Logx.i("Infer", "${st.name} $track/$totalTracks ${entry.name}")
                } finally {
                    listOf(mp3, pcm, vocals, outMp3).forEach { runCatching { it.delete() } }
                }
            }
            writer.finish()
            fos.flush()
            fos.fd.sync()
            fos.close()
            output.delete()
            if (!outPart.renameTo(output)) {
                outPart.copyTo(output, overwrite = true)
                outPart.delete()
            }
            input.delete()
            updateState(
                st.copy(
                    phase = Phase.INFERRED,
                    inferInputOffset = 0,
                    inferOutputOffset = 0,
                    tracksDone = totalTracks,
                    tracksTotal = totalTracks,
                    failedTracks = failed,
                    lastError = null,
                )
            )
            Logx.i("Infer", "done ${st.name} (${totalTracks} tracks, failed=$failed), source tar deleted")
            inf.done = inf.total
        } finally {
            runCatching { fos.close() }
            runCatching { raf.close() }
        }
    }

    private fun mp3OutCopy(src: File, out: java.io.OutputStream) {
        src.inputStream().use { it.copyTo(out, 256 * 1024) }
    }

    // ------------------------------------------------------------------ upload

    private suspend fun uploadLoop() {
        while (currentCoroutineContext().isActive && Settings.stageUploadEnabled) {
            if (manifest == null) {
                delay(1500)
                continue
            }
            if (datasetRepo != Settings.targetRepo) {
                try {
                    Api.ensureDataset(Settings.targetRepo)
                    datasetRepo = Settings.targetRepo
                    Logx.i("Upload", "target dataset ${Settings.targetRepo} ready")
                } catch (e: Exception) {
                    up.error = e.message
                    Logx.e("Upload", "ensure dataset failed", e)
                    delay(5000)
                    continue
                }
            }
            val next = allStates().firstOrNull {
                it.phase == Phase.INFERRED && store.outputFile(it.index).exists()
            }
            if (next == null) {
                up.extra = "没有待上传的 tar"
                delay(2000)
                continue
            }
            try {
                uploadShard(next)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                up.error = e.message
                Logx.e("Upload", "shard ${next.name} failed", e)
                delay(5000)
            }
        }
        up.name = null
        refreshUi()
    }

    private suspend fun uploadShard(st: ShardState) {
        val file = store.outputFile(st.index)
        val size = file.length()
        up.name = st.name
        up.total = size
        up.done = 0
        up.error = null
        up.meter.reset(0)
        val path = "data/${st.name}"
        var lastSave = 0L
        val result = Uploader.upload(
            file = file,
            repo = Settings.targetRepo,
            pathInRepo = path,
            knownOid = st.uploadOid,
            onHashProgress = { done ->
                up.extra = "计算 SHA256 ${TimeFmt.percent(done, size)}"
            },
            onProgress = { sent, total ->
                up.done = sent
                up.total = total
                up.meter.update(sent)
                val now = System.currentTimeMillis()
                if (now - lastSave > 3000) {
                    lastSave = now
                    updateState(st.copy(uploadOffset = sent))
                }
            },
            onOid = { oid -> updateState(st.copy(uploadOid = oid)) },
        )
        updateState(
            st.copy(
                phase = Phase.DONE,
                uploaded = true,
                uploadOid = result.oid,
                uploadOffset = size,
                lastError = null,
            )
        )
        if (Settings.deleteOutputAfterUpload) {
            file.delete()
        }
        Logx.i("Upload", "done ${st.name} -> ${Settings.targetRepo}/$path")
        up.done = size
        up.extra = ""
    }

    // ------------------------------------------------------------------- model

    private fun downloadModel() {
        if (modelJob?.isActive == true) return
        modelJob = scope.launch {
            try {
                modelText = "获取模型信息..."
                refreshUi()
                val url = Settings.modelUrl()
                val head = Api.client.newCall(
                    okhttp3.Request.Builder().url(url).head().build()
                ).execute()
                head.use {
                    var len = it.body?.contentLength() ?: -1L
                    if (len <= 0 && Settings.modelFile == "melband_roformer_vocals_2s_fp16.onnx") {
                        len = 460166681L
                    }
                    val part = Settings.modelPartPath
                    modelText = "下载模型 ${TimeFmt.bytes(len.coerceAtLeast(0))}"
                    val res = Downloader.download(url, part, len, null) { done, total ->
                        modelProgress = if (total > 0) done.toFloat() / total else null
                        modelText = "下载模型 ${TimeFmt.percent(done, total)} · ${TimeFmt.bytes(done)}"
                        refreshUi()
                    }
                    if (!res.complete) throw IllegalStateException("model download incomplete")
                    if (len > 0 && part.length() != len) throw IllegalStateException("model size mismatch")
                    val dst = Settings.modelPath
                    dst.delete()
                    if (!part.renameTo(dst)) {
                        part.copyTo(dst, overwrite = true)
                        part.delete()
                    }
                    separatorDirty = true
                    modelProgress = null
                    modelText = "模型就绪 ${TimeFmt.bytes(dst.length())}"
                    Logx.i("Model", "downloaded ${dst.length()} bytes")
                }
            } catch (e: Exception) {
                modelText = "模型下载失败: ${e.message}"
                Logx.e("Model", "download failed", e)
            }
            refreshUi()
        }
    }

    private fun selfTest() {
        if (modelJob?.isActive == true) return
        modelJob = scope.launch {
            try {
                modelText = "自检: 加载模型/编译 QNN 图..."
                refreshUi()
                ensureSeparator()
                val sep = separator ?: throw IllegalStateException("backend not ready")
                val sp = spec ?: ModelSpec.load(this@PipelineService)
                val input = FloatArray(sp.frames * sp.inputDim) { i ->
                    (0.01 * kotlin.math.sin(i * 0.013)).toFloat()
                }
                val t0 = System.nanoTime()
                sep.run(input)
                val ms = (System.nanoTime() - t0) / 1e6
                val rt = if (ms > 0) 2000.0 / ms else 0.0
                modelText = String.format(
                    Locale.US,
                    "自检 %s: %.0f ms/2s (×%.2f 实时)",
                    sep.backend, ms, rt,
                )
                Logx.i("SelfTest", String.format(Locale.US, "backend=%s chunk=%.0fms realtime=%.2fx", sep.backend, ms, rt))
            } catch (e: Exception) {
                modelText = "自检失败: ${e.message}"
                Logx.e("SelfTest", "failed", e)
            }
            refreshUi()
        }
    }

    private fun importModel(uri: Uri) {        if (modelJob?.isActive == true) return
        modelJob = scope.launch {
            try {
                modelText = "导入模型..."
                refreshUi()
                val part = Settings.modelPartPath
                contentResolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(part).use { output ->
                        input.copyTo(output, 1 shl 20)
                    }
                } ?: throw IllegalStateException("cannot open uri")
                val dst = Settings.modelPath
                dst.delete()
                if (!part.renameTo(dst)) {
                    part.copyTo(dst, overwrite = true)
                    part.delete()
                }
                separatorDirty = true
                modelProgress = null
                modelText = "模型就绪 ${TimeFmt.bytes(dst.length())}"
            } catch (e: Exception) {
                modelText = "导入失败: ${e.message}"
                Logx.e("Model", "import failed", e)
            }
            refreshUi()
        }
    }

    // -------------------------------------------------------------------- ui

    private fun refreshUi() {
        val all = allStates()
        val total = manifest?.shards?.size ?: 0
        val downloaded = all.count { it.phase != Phase.NEW }
        val inferred = all.count { it.phase == Phase.INFERRED || it.phase == Phase.DONE }
        val uploaded = all.count { it.phase == Phase.DONE }

        fun stage(
            holder: ProgressHolder,
            enabled: Boolean,
            done: Int,
            extra: String = "",
        ): StageUi {
            val rate = holder.meter.rate()
            val remainingCurrent = (holder.total - holder.done).coerceAtLeast(0)
            val remainingOverall = all.filter { it.phase == Phase.NEW || it.phase == Phase.DOWNLOADED }
                .sumOf { it.sizeBytes } + remainingCurrent
            val eta = if (rate > 1) TimeFmt.duration((remainingCurrent / rate).roundToLong()) else "--:--"
            return StageUi(
                enabled = enabled,
                running = enabled && holder.name != null,
                done = done,
                total = total,
                currentName = holder.name,
                currentDone = holder.done,
                currentTotal = holder.total,
                speed = TimeFmt.speed(rate),
                eta = eta,
                detail = if (holder.extra.isNotBlank()) holder.extra else extra,
                error = holder.error,
            )
        }

        val model = Settings.modelPath
        val ready = model.exists() && model.length() > 100L * 1024 * 1024
        val text = when {
            modelProgress != null -> modelText
            ready -> "模型就绪 · ${TimeFmt.bytes(model.length())} · ${if (Settings.useNpu) "QNN/HTP" else "CPU"}"
            else -> modelText
        }
        PipelineState.update {
            it.copy(
                modelReady = ready,
                modelText = text,
                modelProgress = modelProgress,
                download = stage(dl, Settings.stageDownloadEnabled, downloaded),
                inference = stage(inf, Settings.stageInferenceEnabled, inferred),
                upload = stage(up, Settings.stageUploadEnabled, uploaded),
                shards = all,
                diskFree = Downloader.freeBytes(),
            )
        }
    }

    // ---------------------------------------------------------- notification

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java)
            val ch = NotificationChannel(CHANNEL, "人声分离流水线", NotificationManager.IMPORTANCE_LOW)
            ch.setShowBadge(false)
            mgr.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(): Notification {
        val ui = PipelineState.flow.value
        val text = "下载 ${ui.download.done}/${ui.download.total} · 推理 ${ui.inference.done}/${ui.inference.total} · 上传 ${ui.upload.done}/${ui.upload.total}"
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vocals)
            .setContentTitle("Mel-Band RoFormer")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(0, 0, false)
            .build()
    }

    private fun updateNotification() {
        runCatching {
            val mgr = getSystemService(NotificationManager::class.java)
            mgr.notify(NOTIF_ID, buildNotification())
        }
    }

    companion object {
        const val CHANNEL = "pipeline"
        const val NOTIF_ID = 42
        const val STAGE_DOWNLOAD = "download"
        const val STAGE_INFERENCE = "inference"
        const val STAGE_UPLOAD = "upload"

        const val ACTION_STAGE = "com.syxppp.melbandqnn.STAGE"
        const val ACTION_ALL = "com.syxppp.melbandqnn.ALL"
        const val ACTION_MODEL_DOWNLOAD = "com.syxppp.melbandqnn.MODEL_DOWNLOAD"
        const val ACTION_MODEL_IMPORT = "com.syxppp.melbandqnn.MODEL_IMPORT"
        const val ACTION_SELFTEST = "com.syxppp.melbandqnn.SELFTEST"
        const val ACTION_REFRESH = "com.syxppp.melbandqnn.REFRESH"
        const val EXTRA_STAGE = "stage"
        const val EXTRA_ENABLED = "enabled"
        const val EXTRA_URI = "uri"

        fun setStage(context: Context, stage: String, enabled: Boolean) {
            val i = Intent(context, PipelineService::class.java)
                .setAction(ACTION_STAGE)
                .putExtra(EXTRA_STAGE, stage)
                .putExtra(EXTRA_ENABLED, enabled)
            androidx.core.content.ContextCompat.startForegroundService(context, i)
        }

        fun setAll(context: Context, enabled: Boolean) {
            val i = Intent(context, PipelineService::class.java)
                .setAction(ACTION_ALL)
                .putExtra(EXTRA_ENABLED, enabled)
            androidx.core.content.ContextCompat.startForegroundService(context, i)
        }

        fun downloadModel(context: Context) {
            val i = Intent(context, PipelineService::class.java).setAction(ACTION_MODEL_DOWNLOAD)
            androidx.core.content.ContextCompat.startForegroundService(context, i)
        }

        fun importModel(context: Context, uri: Uri) {
            val i = Intent(context, PipelineService::class.java)
                .setAction(ACTION_MODEL_IMPORT)
                .putExtra(EXTRA_URI, uri.toString())
            androidx.core.content.ContextCompat.startForegroundService(context, i)
        }

        fun refreshSettings(context: Context) {
            val i = Intent(context, PipelineService::class.java).setAction(ACTION_REFRESH)
            androidx.core.content.ContextCompat.startForegroundService(context, i)
        }

        fun selfTest(context: Context) {
            val i = Intent(context, PipelineService::class.java).setAction(ACTION_SELFTEST)
            androidx.core.content.ContextCompat.startForegroundService(context, i)
        }

        fun ensureStarted(context: Context) {
            val i = Intent(context, PipelineService::class.java)
            androidx.core.content.ContextCompat.startForegroundService(context, i)
        }
    }
}
