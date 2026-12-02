package com.syxppp.melbandqnn

import com.syxppp.melbandqnn.inference.Stft
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class StftTest {
    private fun vectors(): JSONObject {
        val text = javaClass.classLoader!!.getResourceAsStream("stft_vectors.json")!!
            .bufferedReader().readText()
        return JSONObject(text)
    }

    @Test
    fun forwardMatchesTorch() {
        val v = vectors()
        val nFft = v.getInt("n_fft")
        val hop = v.getInt("hop")
        val win = v.getInt("win")
        val length = v.getInt("length")
        val frames = v.getInt("frames")
        val bins = v.getInt("bins")
        val signal = FloatArray(length) { v.getJSONArray("signal").getDouble(it).toFloat() }
        val chunk = FloatArray(length) { signal[it] }
        val stft = Stft(nFft, hop, win)
        val re = FloatArray(bins * frames)
        val im = FloatArray(bins * frames)
        stft.forward(chunk, length, 0, 1, frames, re, im)
        val expRe = v.getJSONArray("re")
        val expIm = v.getJSONArray("im")
        var max = 0f
        for (i in 0 until bins * frames) {
            max = maxOf(max, abs(re[i] - expRe.getDouble(i).toFloat()))
            max = maxOf(max, abs(im[i] - expIm.getDouble(i).toFloat()))
        }
        assertTrue("max diff $max", max < 1e-4f)
    }

    @Test
    fun inverseMatchesTorch() {
        val v = vectors()
        val nFft = v.getInt("n_fft")
        val hop = v.getInt("hop")
        val win = v.getInt("win")
        val length = v.getInt("length")
        val frames = v.getInt("frames")
        val bins = v.getInt("bins")
        val re = FloatArray(bins * frames) { v.getJSONArray("re").getDouble(it).toFloat() }
        val im = FloatArray(bins * frames) { v.getJSONArray("im").getDouble(it).toFloat() }
        val stft = Stft(nFft, hop, win)
        val out = FloatArray(length)
        stft.inverse(re, im, frames, length, out)
        val exp = v.getJSONArray("istft")
        var max = 0f
        for (i in 0 until length) max = maxOf(max, abs(out[i] - exp.getDouble(i).toFloat()))
        assertTrue("max diff $max", max < 1e-4f)
    }

    @Test
    fun roundTripReconstructsSignal() {
        val v = vectors()
        val nFft = v.getInt("n_fft")
        val hop = v.getInt("hop")
        val win = v.getInt("win")
        val length = v.getInt("length")
        val frames = v.getInt("frames")
        val bins = v.getInt("bins")
        val signal = FloatArray(length) { v.getJSONArray("signal").getDouble(it).toFloat() }
        val stft = Stft(nFft, hop, win)
        val re = FloatArray(bins * frames)
        val im = FloatArray(bins * frames)
        stft.forward(signal, length, 0, 1, frames, re, im)
        val out = FloatArray(length)
        stft.inverse(re, im, frames, length, out)
        var max = 0f
        for (i in 0 until length) max = maxOf(max, abs(out[i] - signal[i]))
        assertTrue("max diff $max", max < 1e-3f)
    }
}
