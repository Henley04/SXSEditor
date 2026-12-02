package com.syxppp.melbandqnn.util

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToLong

object TimeFmt {
    private val logFmt = SimpleDateFormat("HH:mm:ss", Locale.US)

    fun hhmmss(): String = logFmt.format(Date())

    fun duration(seconds: Long): String {
        if (seconds <= 0 || seconds > 99L * 24 * 3600) return "--:--"
        val h = seconds / 3600
        val m = (seconds % 3600) / 60
        val s = seconds % 60
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s)
        else String.format(Locale.US, "%02d:%02d", m, s)
    }

    fun bytes(n: Long): String {
        if (n < 1024) return "$n B"
        val kb = n / 1024.0
        if (kb < 1024) return String.format(Locale.US, "%.1f KB", kb)
        val mb = kb / 1024.0
        if (mb < 1024) return String.format(Locale.US, "%.1f MB", mb)
        return String.format(Locale.US, "%.2f GB", mb / 1024.0)
    }

    fun speed(bytesPerSec: Double): String {
        if (bytesPerSec < 1) return "--"
        val mb = bytesPerSec / 1024.0 / 1024.0
        return if (mb < 1) String.format(Locale.US, "%.0f KB/s", bytesPerSec / 1024.0)
        else String.format(Locale.US, "%.1f MB/s", mb)
    }

    fun percent(done: Long, total: Long): String {
        if (total <= 0) return "0%"
        return String.format(Locale.US, "%.1f%%", done * 100.0 / total)
    }

    fun eta(remainingBytes: Long, rate: Double): String {
        if (rate < 1) return "--:--"
        return duration((remainingBytes / rate).roundToLong())
    }
}
