package com.syxppp.melbandqnn

import com.syxppp.melbandqnn.tar.TarReader
import com.syxppp.melbandqnn.tar.TarWriter
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile

class TarTest {

    @Test
    fun writeAndReadBack() {
        val bos = ByteArrayOutputStream()
        val writer = TarWriter(bos)
        val json = """{"id":"abc"}""".toByteArray()
        val mp3 = ByteArray(1000) { (it % 251).toByte() }
        writer.addBytes("abc.json", json)
        writer.addEntry("abc.mp3", mp3.size.toLong()) { it.write(mp3) }
        writer.finish()

        val file = File.createTempFile("tar-test", ".tar")
        file.writeBytes(bos.toByteArray())
        RandomAccessFile(file, "r").use { raf ->
            val reader = TarReader(raf)
            val e1 = reader.nextEntry()!!
            assertEquals("abc.json", e1.name)
            assertEquals(12L, e1.size)
            assertArrayEquals(json, reader.readEntryBytes(e1))
            reader.skipEntry(e1)
            val e2 = reader.nextEntry()!!
            assertEquals("abc.mp3", e2.name)
            assertArrayEquals(mp3, reader.readEntryBytes(e2))
            reader.skipEntry(e2)
            assertNull(reader.nextEntry())
        }
        file.delete()
    }

    @Test
    fun resumeFromOffset() {
        val first = ByteArrayOutputStream()
        val w1 = TarWriter(first)
        w1.addBytes("a.json", "{}".toByteArray())
        val bytes = first.toByteArray()
        val offset = w1.bytesWritten

        val second = ByteArrayOutputStream()
        val w2 = TarWriter(second, offset)
        w2.addBytes("b.json", "{}".toByteArray())
        w2.finish()
        assertEquals(offset + second.size(), w2.bytesWritten)
    }

    @Test
    fun readsPaxPath() {
        // tiny tar: pax header declaring path=long/name.json + a placeholder file
        val content = "{}".toByteArray()
        val record = "path=long/name.json\n"
        // pax record format: "<total length> <key>=<value>\n"
        val total = record.length + 3 // digits for a 2-3 digit length
        val paxText = "$total $record"
        val pax = paxText.toByteArray()
        val bos = ByteArrayOutputStream()
        writeRaw(bos, "pax", pax.size.toLong(), 'x', pax)
        writeRaw(bos, "placeholder.json", content.size.toLong(), '0', content)
        bos.write(ByteArray(1024))

        val file = File.createTempFile("tar-pax", ".tar")
        file.writeBytes(bos.toByteArray())
        RandomAccessFile(file, "r").use { raf ->
            val reader = TarReader(raf)
            val entry = reader.nextEntry()!!
            assertEquals("long/name.json", entry.name)
            assertArrayEquals(content, reader.readEntryBytes(entry))
        }
        file.delete()
    }

    private fun writeRaw(out: ByteArrayOutputStream, name: String, size: Long, type: Char, data: ByteArray) {
        val h = ByteArray(512)
        val n = name.toByteArray()
        System.arraycopy(n, 0, h, 0, minOf(n.size, 100))
        val s = String.format("%011o", size)
        for (i in 0 until 11) h[124 + i] = s[i].code.toByte()
        h[135] = 0
        h[156] = type.code.toByte()
        for (i in 148 until 156) h[i] = ' '.code.toByte()
        var sum = 0
        for (b in h) sum += b.toInt() and 0xff
        val chk = String.format("%06o", sum)
        for (i in 0 until 6) h[148 + i] = chk[i].code.toByte()
        h[154] = 0
        h[155] = ' '.code.toByte()
        out.write(h)
        out.write(data)
        val pad = ((size + 511) / 512 * 512 - size).toInt()
        if (pad > 0) out.write(ByteArray(pad))
    }
}
