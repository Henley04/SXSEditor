package com.syxppp.melbandqnn.audio

import de.sciss.jump3r.lowlevel.LameEncoder
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import javax.sound.sampled.AudioFormat

/** 44.1 kHz stereo PCM -> MP3 using the pure-Java LAME port (jump3r). */
object Mp3Encoder {

    /**
     * @param bitRate kbps, 192 by default (the source dataset uses ~166-182 kbps VBR)
     * @return number of bytes written
     */
    fun encode(pcm: File, out: File, bitRate: Int = 192): Long {
        val format = AudioFormat(44100f, 16, 2, true, false)
        val encoder = LameEncoder(
            format,
            bitRate,
            LameEncoder.CHANNEL_MODE_JOINT_STEREO,
            LameEncoder.QUALITY_HIGH,
            false,
        )
        try {
            val pcmBuf = ByteArray(encoder.getPCMBufferSize())
            val mp3Buf = ByteArray(encoder.getMP3BufferSize())
            var written = 0L
            RandomAccessFile(pcm, "r").use { raf ->
                FileOutputStream(out).use { fos ->
                    var eof = false
                    while (!eof) {
                        var read = 0
                        while (read < pcmBuf.size) {
                            val n = raf.read(pcmBuf, read, pcmBuf.size - read)
                            if (n < 0) {
                                eof = true
                                break
                            }
                            read += n
                        }
                        if (read == 0) break
                        val aligned = read / 4 * 4
                        if (aligned > 0) {
                            val n = encoder.encodeBuffer(pcmBuf, 0, aligned, mp3Buf)
                            if (n > 0) {
                                fos.write(mp3Buf, 0, n)
                                written += n
                            }
                        }
                    }
                    val n = encoder.encodeFinish(mp3Buf)
                    if (n > 0) {
                        fos.write(mp3Buf, 0, n)
                        written += n
                    }
                }
            }
            return written
        } finally {
            encoder.close()
        }
    }
}
