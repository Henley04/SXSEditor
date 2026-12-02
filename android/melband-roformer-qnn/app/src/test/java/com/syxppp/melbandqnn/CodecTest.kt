package com.syxppp.melbandqnn

import com.syxppp.melbandqnn.audio.Mp3Encoder
import com.syxppp.melbandqnn.util.HalfFloat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.FileOutputStream
import kotlin.math.PI
import kotlin.math.sin

class CodecTest {

    @Test
    fun halfFloatRoundTrip() {
        val values = floatArrayOf(0f, 1f, -1f, 0.5f, 1e-3f, 123.5f, -0.000123f, 65504f)
        for (v in values) {
            val back = HalfFloat.halfToFloat(HalfFloat.floatToHalf(v))
            val tol = maxOf(1e-6f, kotlin.math.abs(v) * 1e-3f)
            assertEquals("value $v", v, back, tol)
        }
    }

    @Test
    fun mp3EncoderProducesFrames() {
        val pcm = File.createTempFile("tone", ".pcm")
        val frames = 44100
        val bytes = ByteArray(frames * 4)
        for (i in 0 until frames) {
            val v = (sin(2 * PI * 440 * i / 44100.0) * 12000).toInt()
            bytes[i * 4] = (v and 0xff).toByte()
            bytes[i * 4 + 1] = ((v shr 8) and 0xff).toByte()
            bytes[i * 4 + 2] = (v and 0xff).toByte()
            bytes[i * 4 + 3] = ((v shr 8) and 0xff).toByte()
        }
        FileOutputStream(pcm).use { it.write(bytes) }
        val mp3 = File.createTempFile("tone", ".mp3")
        val size = Mp3Encoder.encode(pcm, mp3)
        assertTrue("size=$size", size > 8000)
        val head = mp3.readBytes().take(2)
        assertEquals(0xFF, head[0].toInt() and 0xff)
        assertEquals(0xE0, head[1].toInt() and 0xE0)
        pcm.delete()
        mp3.delete()
    }
}
