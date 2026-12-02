package com.syxppp.melbandqnn.inference

import org.jtransforms.fft.FloatFFT_1D
import kotlin.math.PI
import kotlin.math.cos

/**
 * STFT / ISTFT matching torch.stft(center=True, pad_mode="reflect") and
 * torch.istft for a periodic Hann window.
 */
class Stft(val nFft: Int, val hop: Int, val winLength: Int) {
    val pad = nFft / 2
    val bins = nFft / 2 + 1
    private val fft = FloatFFT_1D(nFft.toLong())
    private val window = FloatArray(winLength) {
        0.5f - 0.5f * cos(2.0 * PI * it / winLength).toFloat()
    }
    private val frame = FloatArray(2 * nFft)
    private val full = FloatArray(nFft * 2)
    private var acc = FloatArray(0)
    private var env = FloatArray(0)

    fun forward(
        chunk: FloatArray,
        chunkFrames: Int,
        channel: Int,
        channels: Int,
        frames: Int,
        outRe: FloatArray,
        outIm: FloatArray,
    ) {
        for (t in 0 until frames) {
            for (n in 0 until nFft) {
                frame[n] = if (n < winLength) {
                    val src = t * hop + n - pad
                    val idx = reflect(src, chunkFrames)
                    chunk[idx * channels + channel] * window[n]
                } else {
                    0f
                }
            }
            fft.realForwardFull(frame)
            val base = t
            for (f in 0 until bins) {
                outRe[f * frames + base] = frame[2 * f]
                outIm[f * frames + base] = frame[2 * f + 1]
            }
        }
    }

    private fun reflect(i: Int, length: Int): Int {
        if (i < 0) return -i
        if (i >= length) return 2 * length - 2 - i
        return i
    }

    fun inverse(
        re: FloatArray,
        im: FloatArray,
        frames: Int,
        length: Int,
        out: FloatArray,
    ) {
        val total = (frames - 1) * hop + nFft
        if (acc.size < total) {
            acc = FloatArray(total)
            env = FloatArray(total)
        } else {
            java.util.Arrays.fill(acc, 0, total, 0f)
            java.util.Arrays.fill(env, 0, total, 0f)
        }
        for (t in 0 until frames) {
            for (f in 0 until bins) {
                full[2 * f] = re[f * frames + t]
                full[2 * f + 1] = im[f * frames + t]
            }
            for (f in bins until nFft) {
                val m = nFft - f
                full[2 * f] = re[m * frames + t]
                full[2 * f + 1] = -im[m * frames + t]
            }
            fft.complexInverse(full, true)
            val start = t * hop
            for (n in 0 until winLength) {
                val p = start + n
                acc[p] += full[2 * n] * window[n]
                env[p] += window[n] * window[n]
            }
        }
        for (i in 0 until length) {
            val p = pad + i
            val e = if (p < env.size) env[p] else 0f
            out[i] = if (e > 1e-8f) acc[p] / e else 0f
        }
    }
}
