package com.syxppp.melbandqnn.util

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import java.io.File

/** Rolling log shown in the UI and persisted to a bounded file. */
object Logx {
    private const val MAX_LINES = 400
    private const val MAX_FILE = 2 * 1024 * 1024
    private lateinit var file: File
    private val lines = ArrayDeque<String>()
    val flow = MutableStateFlow("")

    fun init(context: Context) {
        file = File(context.filesDir, "pipeline.log")
        if (file.exists() && file.length() > MAX_FILE) file.delete()
        flow.value = lines.joinToString("\n")
    }

    @Synchronized
    fun i(tag: String, message: String) {
        val line = "${TimeFmt.hhmmss()} [$tag] $message"
        lines.addLast(line)
        while (lines.size > MAX_LINES) lines.removeFirst()
        flow.value = lines.joinToString("\n")
        runCatching {
            file.appendText(line + "\n")
        }
        android.util.Log.i("MelBandQnn", line)
    }

    fun e(tag: String, message: String, tr: Throwable? = null) {
        i(tag, "ERROR $message${tr?.let { ": ${it.message}" } ?: ""}")
        tr?.printStackTrace()
    }
}
