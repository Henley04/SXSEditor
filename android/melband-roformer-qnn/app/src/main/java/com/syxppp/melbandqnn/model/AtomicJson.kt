package com.syxppp.melbandqnn.model

import org.json.JSONObject
import java.io.File

object AtomicJson {
    @Synchronized
    fun write(target: File, obj: JSONObject) {
        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, target.name + ".tmp")
        tmp.writeText(obj.toString())
        if (!tmp.renameTo(target)) {
            target.delete()
            tmp.renameTo(target)
        }
    }
}
