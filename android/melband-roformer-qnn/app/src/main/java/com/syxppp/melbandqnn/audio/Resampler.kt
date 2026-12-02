package com.syxppp.melbandqnn.audio

import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import kotlin.math.floor
import kotlin.math.sqrt

/** Converts arbitrary PCM s16 into stereo 44.1 kHz and computes track statistics. */
object Resampler {

    private const val BLOCK_FRAMES = 16384

    fun convert(src: File, dst: File, srcRate: Int, srcChannels: Int, dstRate: Int = 44100): PcmInfo {
        val channels = srcChannels.coerceIn(1, 2)
        val same = srcRate == dstRate
        var sum = 0.0
        var sumSq = 0.0
        var outFrames = 0L
        val outBuf = FloatArray(8192 * 2)
        var outCount = 0

        FileOutputStream(dst).use { fos ->
            fun flush() {
                if (outCount == 0) return
                val bytes = ByteArray(outCount * 2)
                for (i in 0 until outCount) {
                    val v = (outBuf[i] * 32767f).toInt().coerceIn(-32768, 32767)
                    bytes[i * 2] = (v and 0xff).toByte()
                    bytes[i * 2 + 1] = ((v shr 8) and 0xff).toByte()
                }
                fos.write(bytes)
                outCount = 0
            }

            fun emit(l: Float, r: Float) {
                val m = (l + r) * 0.5f
                sum += m
                sumSq += m.toDouble() * m
                outFrames++
                outBuf[outCount++] = l
                outBuf[outCount++] = r
                if (outCount >= outBuf.size) flush()
            }

            RandomAccessFile(src, "r").use { raf ->
                val frameBytes = channels * 2
                val byteBuf = ByteArray(BLOCK_FRAMES * frameBytes)
                var carryL = 0f
                var carryR = 0f
                var hasCarry = false
                // Position inside the current block (in source frames).
                var pos = 0.0
                val ratio = if (same) 1.0 else srcRate.toDouble() / dstRate

                while (true) {
                    var read = 0
                    while (read < byteBuf.size) {
                        val n = raf.read(byteBuf, read, byteBuf.size - read)
                        if (n < 0) break
                        read += n
                    }
                    val frames = read / frameBytes
                    if (frames == 0) break

                    val base = if (hasCarry) 1 else 0
                    val total = frames + base
                    val bl = FloatArray(total)
                    val br = FloatArray(total)
                    if (hasCarry) {
                        bl[0] = carryL
                        br[0] = carryR
                    }
                    for (f in 0 until frames) {
                        val off = f * frameBytes
                        if (channels == 1) {
                            val v = readS16(byteBuf, off) / 32768f
                            bl[base + f] = v
                            br[base + f] = v
                        } else {
                            bl[base + f] = readS16(byteBuf, off) / 32768f
                            br[base + f] = readS16(byteBuf, off + 2) / 32768f
                        }
                    }

                    while (pos < total - 1) {
                        val i0 = floor(pos).toInt()
                        val frac = (pos - i0).toFloat()
                        val l0 = bl[i0]
                        val r0 = br[i0]
                        val l1 = bl[i0 + 1]
                        val r1 = br[i0 + 1]
                        emit(l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac)
                        pos += ratio
                    }
                    pos -= (total - 1)
                    carryL = bl[total - 1]
                    carryR = br[total - 1]
                    hasCarry = true
                    if (read < byteBuf.size) break
                }
            }
            flush()
        }
        val mean = if (outFrames > 0) (sum / outFrames).toFloat() else 0f
        val variance = if (outFrames > 0) (sumSq / outFrames - mean.toDouble() * mean).coerceAtLeast(0.0) else 0.0
        return PcmInfo(dstRate, 2, outFrames, mean, sqrt(variance).toFloat())
    }

    private fun readS16(b: ByteArray, off: Int): Int {
        val lo = b[off].toInt() and 0xff
        val hi = b[off + 1].toInt()
        return (hi shl 8) or lo
    }
}
