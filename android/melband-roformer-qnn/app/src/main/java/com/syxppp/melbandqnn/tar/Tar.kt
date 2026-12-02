package com.syxppp.melbandqnn.tar

import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile

data class TarEntry(val name: String, val size: Long, val dataOffset: Long) {
    val isFile: Boolean get() = !name.endsWith("/")
}

/** Sequential/seekable tar reader with pax and GNU long-name support. */
class TarReader(private val raf: RandomAccessFile) {
    private var pos: Long = 0
    private var pendingPath: String? = null
    private var pendingPaxSize: Long? = null

    fun position(): Long = pos

    fun seek(offset: Long) {
        pos = offset
        raf.seek(offset)
    }

    fun nextEntry(): TarEntry? {
        while (true) {
            if (pos + 512 > raf.length()) return null
            raf.seek(pos)
            val header = ByteArray(512)
            var read = 0
            while (read < 512) {
                val n = raf.read(header, read, 512 - read)
                if (n < 0) return null
                read += n
            }
            if (header.all { it.toInt() == 0 }) return null

            var name = readString(header, 0, 100)
            val prefix = readString(header, 345, 155)
            if (prefix.isNotEmpty()) name = "$prefix/$name"
            val size = readOctal(header, 124, 12)
            val type = header[156].toInt().toChar()

            val dataOffset = pos + 512
            val padded = align512(size)

            when (type) {
                'x', 'g' -> {
                    // pax extended header
                    if (size > 1024 * 1024) throw IllegalStateException("pax header too large")
                    val data = ByteArray(size.toInt())
                    raf.seek(dataOffset)
                    raf.readFully(data)
                    parsePax(String(data, Charsets.UTF_8))
                    pos = dataOffset + padded
                    continue
                }
                'L' -> {
                    if (size > 65536) throw IllegalStateException("long name too large")
                    val data = ByteArray(size.toInt())
                    raf.seek(dataOffset)
                    raf.readFully(data)
                    pendingPath = String(data, Charsets.UTF_8).trimEnd('\u0000', '\n')
                    pos = dataOffset + padded
                    continue
                }
                '0', '\u0000', '7' -> {
                    val finalName = pendingPath ?: name
                    val finalSize = pendingPaxSize ?: size
                    pendingPath = null
                    pendingPaxSize = null
                    pos = dataOffset
                    return TarEntry(normalize(finalName), finalSize, dataOffset)
                }
                else -> {
                    // directory / other metadata: skip
                    pos = dataOffset + padded
                }
            }
        }
    }

    fun readEntryBytes(entry: TarEntry, limit: Long = 64L * 1024 * 1024): ByteArray {
        if (entry.size > limit) throw IllegalStateException("entry too large: ${entry.size}")
        val data = ByteArray(entry.size.toInt())
        raf.seek(entry.dataOffset)
        raf.readFully(data)
        return data
    }

    /** Copies entry data to [out] without loading it all into memory. */
    fun copyEntryTo(entry: TarEntry, out: OutputStream) {
        raf.seek(entry.dataOffset)
        var left = entry.size
        val buf = ByteArray(256 * 1024)
        while (left > 0) {
            val n = raf.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
            if (n < 0) throw EOFException("truncated tar entry")
            out.write(buf, 0, n)
            left -= n
        }
    }

    fun skipEntry(entry: TarEntry) {
        pos = entry.dataOffset + align512(entry.size)
    }

    private fun parsePax(text: String) {
        var i = 0
        while (i < text.length) {
            val space = text.indexOf(' ', i)
            if (space < 0) break
            val len = text.substring(i, space).toIntOrNull() ?: break
            if (len <= 0 || i + len > text.length) break
            val record = text.substring(space + 1, i + len).trimEnd('\n')
            val eq = record.indexOf('=')
            if (eq > 0) {
                val key = record.substring(0, eq)
                val value = record.substring(eq + 1)
                when (key) {
                    "path" -> pendingPath = value
                    "size" -> pendingPaxSize = value.toLongOrNull()
                }
            }
            i += len
        }
    }

    private fun normalize(name: String): String {
        var n = name
        while (n.startsWith("./")) n = n.substring(2)
        return n
    }

    companion object {
        fun align512(v: Long): Long = (v + 511) / 512 * 512

        private fun readString(b: ByteArray, off: Int, len: Int): String {
            var end = off
            while (end < off + len && b[end].toInt() != 0) end++
            return String(b, off, end - off, Charsets.UTF_8)
        }

        private fun readOctal(b: ByteArray, off: Int, len: Int): Long {
            var v = 0L
            var seen = false
            for (i in off until off + len) {
                val c = b[i].toInt() and 0xff
                if (c == 0 || c == ' '.code) {
                    if (seen) break else continue
                }
                if (c < '0'.code || c > '7'.code) break
                v = v * 8 + (c - '0'.code)
                seen = true
            }
            return v
        }
    }
}

/** Streaming tar writer (ustar format, one file per entry). */
class TarWriter(private val out: OutputStream, initialBytes: Long = 0) {
    var bytesWritten: Long = initialBytes
        private set

    fun addEntry(name: String, size: Long, mode: Int = 0b110100100, mtime: Long = System.currentTimeMillis() / 1000, data: (OutputStream) -> Unit) {
        val header = buildHeader(name, size, mode, mtime)
        out.write(header)
        bytesWritten += 512
        val counting = CountingOutputStream(out)
        data(counting)
        if (counting.count != size) {
            throw IllegalStateException("entry $name wrote ${counting.count} bytes, expected $size")
        }
        bytesWritten += counting.count
        val pad = TarReader.align512(size) - size
        if (pad > 0) {
            out.write(ByteArray(pad.toInt()))
            bytesWritten += pad
        }
    }

    fun addBytes(name: String, data: ByteArray) = addEntry(name, data.size.toLong()) { it.write(data) }

    fun finish() {
        out.write(ByteArray(1024))
        out.flush()
        bytesWritten += 1024
    }

    private fun buildHeader(name: String, size: Long, mode: Int, mtime: Long): ByteArray {
        val h = ByteArray(512)
        var n = name
        var prefix = ""
        if (n.toByteArray(Charsets.UTF_8).size > 100) {
            val idx = n.lastIndexOf('/', 155)
            if (idx > 0) {
                prefix = n.substring(0, idx)
                n = n.substring(idx + 1)
            }
        }
        writeString(h, 0, 100, n)
        writeOctal(h, 100, 8, mode.toLong())
        writeOctal(h, 108, 8, 0)
        writeOctal(h, 116, 8, 0)
        writeOctal(h, 124, 12, size)
        writeOctal(h, 136, 12, mtime)
        h[156] = '0'.code.toByte()
        writeString(h, 257, 6, "ustar")
        h[262] = 0
        h[263] = '0'.code.toByte()
        h[264] = '0'.code.toByte()
        writeString(h, 265, 32, "root")
        writeString(h, 297, 32, "root")
        writeString(h, 345, 155, prefix)
        for (i in 148 until 156) h[i] = ' '.code.toByte()
        var sum = 0
        for (b in h) sum += b.toInt() and 0xff
        val chk = String.format("%06o", sum)
        for (i in 0 until 6) h[148 + i] = chk[i].code.toByte()
        h[154] = 0
        h[155] = ' '.code.toByte()
        return h
    }

    private fun writeString(h: ByteArray, off: Int, len: Int, s: String) {
        val b = s.toByteArray(Charsets.UTF_8)
        System.arraycopy(b, 0, h, off, minOf(b.size, len))
    }

    private fun writeOctal(h: ByteArray, off: Int, len: Int, v: Long) {
        val s = String.format("%0${len - 1}o", v)
        for (i in 0 until len - 1) h[off + i] = s[i].code.toByte()
        h[off + len - 1] = 0
    }

    private class CountingOutputStream(private val inner: OutputStream) : OutputStream() {
        var count = 0L
        override fun write(b: Int) {
            inner.write(b); count++
        }
        override fun write(b: ByteArray, off: Int, len: Int) {
            inner.write(b, off, len); count += len
        }
        override fun flush() = inner.flush()
    }
}
