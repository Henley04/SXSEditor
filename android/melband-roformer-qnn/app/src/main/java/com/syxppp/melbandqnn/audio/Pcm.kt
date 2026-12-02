package com.syxppp.melbandqnn.audio

import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import kotlin.math.sqrt

data class PcmInfo(
    val sampleRate: Int,
    val channels: Int,
    val frames: Long,
    val mean: Float,
    val std: Float,
)

object Pcm {
    /** Reads interleaved s16 samples and returns them as floats in [-1, 1]. */
    fun readS16(file: File, startFrame: Long, frames: Int, channels: Int): FloatArray {
        val out = FloatArray(frames * channels)
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(startFrame * channels * 2L)
            val bytes = ByteArray(frames * channels * 2)
            var read = 0
            while (read < bytes.size) {
                val n = raf.read(bytes, read, bytes.size - read)
                if (n < 0) break
                read += n
            }
            val usable = read / 2
            for (i in 0 until usable) {
                val lo = bytes[i * 2].toInt() and 0xff
                val hi = bytes[i * 2 + 1].toInt()
                val v = (hi shl 8) or lo
                out[i] = v / 32768f
            }
        }
        return out
    }

    fun writeS16(file: File, samples: FloatArray, count: Int, append: Boolean = true) {
        val bytes = ByteArray(count * 2)
        for (i in 0 until count) {
            val v = (samples[i] * 32767f).toInt().coerceIn(-32768, 32767)
            bytes[i * 2] = (v and 0xff).toByte()
            bytes[i * 2 + 1] = ((v shr 8) and 0xff).toByte()
        }
        FileOutputStream(file, append).use { it.write(bytes) }
    }

    fun computeStats(file: File, channels: Int): Pair<Float, Float> {
        var sum = 0.0
        var sumSq = 0.0
        var count = 0L
        RandomAccessFile(file, "r").use { raf ->
            val buf = ByteArray(256 * 1024 * 2)
            var carry = -1
            while (true) {
                val n = raf.read(buf)
                if (n < 0) break
                var i = 0
                if (carry >= 0) {
                    // not used: we always read whole frames because buffer is even
                }
                while (i + channels * 2 <= n) {
                    var v = 0f
                    for (c in 0 until channels) {
                        val lo = buf[i + c * 2].toInt() and 0xff
                        val hi = buf[i + c * 2 + 1].toInt()
                        v += ((hi shl 8) or lo) / 32768f
                    }
                    v /= channels
                    sum += v
                    sumSq += v.toDouble() * v
                    count++
                    i += channels * 2
                }
            }
        }
        if (count == 0L) return 0f to 0f
        val mean = (sum / count).toFloat()
        val variance = (sumSq / count - mean.toDouble() * mean).coerceAtLeast(0.0)
        return mean to sqrt(variance).toFloat()
    }
}
