package com.syxppp.melbandqnn.inference

import com.syxppp.melbandqnn.audio.PcmInfo
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import kotlin.math.min

/**
 * Streaming vocal separation for one track:
 * PCM s16 -> 2 s chunks with 25% overlap -> STFT -> QNN masks -> masked ISTFT
 * -> weighted overlap-add -> s16 PCM.
 */
class VocalSeparator(
    private val separator: OrtSeparator,
    private val spec: ModelSpec,
) {
    private val stft = Stft(spec.nFft, spec.hopLength, spec.winLength)
    private val segment = spec.chunkSamples
    private val stride = segment * 3 / 4
    private val weight = FloatArray(segment) { i ->
        val v = if (i < segment / 2) (i + 1).toFloat() else (segment - i).toFloat()
        v / (segment / 2).toFloat()
    }
    private val chunk = FloatArray(segment * 2)
    private val stftRe = Array(2) { FloatArray(spec.freqBins * spec.frames) }
    private val stftIm = Array(2) { FloatArray(spec.freqBins * spec.frames) }
    private val maskedRe = Array(2) { FloatArray(spec.freqBins * spec.frames) }
    private val maskedIm = Array(2) { FloatArray(spec.freqBins * spec.frames) }
    private val maskSumRe = FloatArray(spec.freqBins * 2 * spec.frames)
    private val maskSumIm = FloatArray(spec.freqBins * 2 * spec.frames)
    private val maskOps = MaskOps(spec)
    private val modelInput = FloatArray(spec.frames * spec.inputDim)
    private val istftL = FloatArray(segment)
    private val istftR = FloatArray(segment)

    /**
     * @param onProgress called with processed source frames
     * @return number of output frames
     */
    suspend fun separate(
        pcmFile: File,
        outFile: File,
        info: PcmInfo,
        onProgress: (Long) -> Unit,
    ): Long {
        val total = info.frames
        val std = if (info.std < 1e-6f) 1e-6f else info.std
        val mean = info.mean
        val acc = FloatArray(2 * segment * 2)
        val wsum = FloatArray(2 * segment)
        var flushPos = 0L
        var outFrames = 0L
        val out = BufferedOutputStream(FileOutputStream(outFile), 1 shl 20)
        val outBytes = ByteArray(64 * 1024)
        var outCount = 0

        fun flush(count: Int) {
            if (count <= 0) return
            outCount = 0
            for (i in 0 until count) {
                val w = wsum[i]
                val inv = if (w > 1e-8f) 1f / w else 0f
                val l = (acc[i * 2] * inv) * std + mean
                val r = (acc[i * 2 + 1] * inv) * std + mean
                putS16(outBytes, outCount, l)
                putS16(outBytes, outCount + 2, r)
                outCount += 4
                if (outCount >= outBytes.size) {
                    out.write(outBytes, 0, outCount)
                    outCount = 0
                }
            }
            if (outCount > 0) {
                out.write(outBytes, 0, outCount)
                outCount = 0
            }
            outFrames += count
            // shift accumulation window
            if (count < wsum.size) {
                System.arraycopy(acc, count * 2, acc, 0, (acc.size - count * 2))
                System.arraycopy(wsum, count, wsum, 0, wsum.size - count)
                java.util.Arrays.fill(wsum, wsum.size - count, wsum.size, 0f)
                java.util.Arrays.fill(acc, acc.size - count * 2, acc.size, 0f)
            } else {
                java.util.Arrays.fill(acc, 0f)
                java.util.Arrays.fill(wsum, 0f)
            }
        }

        RandomAccessFile(pcmFile, "r").use { raf ->
            var offset = 0L
            while (offset < total) {
                currentCoroutineContext().ensureActive()
                val length = min(segment.toLong(), total - offset).toInt()
                java.util.Arrays.fill(chunk, 0f)
                raf.seek(offset * 4)
                val bytes = ByteArray(length * 4)
                var read = 0
                while (read < bytes.size) {
                    val n = raf.read(bytes, read, bytes.size - read)
                    if (n < 0) break
                    read += n
                }
                val usable = read / 4
                for (i in 0 until usable) {
                    val l = readS16(bytes, i * 4) / 32768f
                    val r = readS16(bytes, i * 4 + 2) / 32768f
                    chunk[i * 2] = (l - mean) / std
                    chunk[i * 2 + 1] = (r - mean) / std
                }

                for (c in 0..1) {
                    stft.forward(chunk, segment, c, 2, spec.frames, stftRe[c], stftIm[c])
                }
                buildModelInput()
                val masks = separator.run(modelInput)
                maskOps.average(masks, maskSumRe, maskSumIm)
                for (c in 0..1) {
                    maskOps.apply(c, stftRe[c], stftIm[c], maskSumRe, maskSumIm, maskedRe[c], maskedIm[c])
                    val dst = if (c == 0) istftL else istftR
                    stft.inverse(maskedRe[c], maskedIm[c], spec.frames, length, dst)
                }

                val local = (offset - flushPos).toInt()
                for (i in 0 until length) {
                    val w = weight[i]
                    acc[(local + i) * 2] += istftL[i] * w
                    acc[(local + i) * 2 + 1] += istftR[i] * w
                    wsum[local + i] += w
                }
                val flushCount = (min(offset + stride, total) - flushPos).toInt()
                flush(flushCount)
                flushPos += flushCount
                offset += stride
                onProgress(offset)
            }
        }
        val remaining = (total - flushPos).toInt()
        flush(remaining)
        out.flush()
        out.close()
        return outFrames
    }

    private fun buildModelInput() {
        var out = 0
        for (t in 0 until spec.frames) {
            for (k in 0 until spec.inputRows) {
                val row = spec.freqIndices[k]
                val f = row ushr 1
                val c = row and 1
                modelInput[out++] = stftRe[c][f * spec.frames + t]
                modelInput[out++] = stftIm[c][f * spec.frames + t]
            }
        }
    }

    private fun putS16(buf: ByteArray, off: Int, v: Float) {
        val s = (v * 32767f).toInt().coerceIn(-32768, 32767)
        buf[off] = (s and 0xff).toByte()
        buf[off + 1] = ((s shr 8) and 0xff).toByte()
    }

    private fun readS16(b: ByteArray, off: Int): Int {
        val lo = b[off].toInt() and 0xff
        val hi = b[off + 1].toInt()
        return (hi shl 8) or lo
    }
}
