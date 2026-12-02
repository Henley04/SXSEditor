package com.syxppp.melbandqnn

import android.content.Context
import android.content.SharedPreferences
import java.io.File

/** Persistent user settings and storage layout. */
object Settings {
    const val DEFAULT_TOKEN = "ms-d5b1accc-2b8b-40c2-90ac-e55f0c16a283"

    private lateinit var prefs: SharedPreferences
    lateinit var dataRoot: File
        private set

    fun init(context: Context) {
        prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)
        val external = context.getExternalFilesDir(null)
        dataRoot = (external ?: context.filesDir).resolve("melband")
        dataRoot.mkdirs()
        File(dataRoot, "state").mkdirs()
        File(dataRoot, "in").mkdirs()
        File(dataRoot, "out").mkdirs()
        File(dataRoot, "tmp").mkdirs()
        File(dataRoot, "models").mkdirs()
        File(dataRoot, "logs").mkdirs()
    }

    var token: String
        get() = prefs.getString("token", DEFAULT_TOKEN) ?: DEFAULT_TOKEN
        set(v) = prefs.edit().putString("token", v).apply()

    var sourceRepo: String
        get() = prefs.getString("sourceRepo", "syxppp/ja-singing-voice-base")!!
        set(v) = prefs.edit().putString("sourceRepo", v).apply()

    var targetRepo: String
        get() = prefs.getString("targetRepo", "syxppp/ja-singing-voice-vocals")!!
        set(v) = prefs.edit().putString("targetRepo", v).apply()

    var modelRepo: String
        get() = prefs.getString("modelRepo", "syxppp/melband-roformer-vocals")!!
        set(v) = prefs.edit().putString("modelRepo", v).apply()

    var modelFile: String
        get() = prefs.getString("modelFile", "melband_roformer_vocals_2s_fp16.onnx")!!
        set(v) = prefs.edit().putString("modelFile", v).apply()

    var useNpu: Boolean
        get() = prefs.getBoolean("useNpu", true)
        set(v) = prefs.edit().putBoolean("useNpu", v).apply()

    var deleteOutputAfterUpload: Boolean
        get() = prefs.getBoolean("deleteOutput", true)
        set(v) = prefs.edit().putBoolean("deleteOutput", v).apply()

    /** Max finished downloads waiting for inference (bounds disk usage). */
    var downloadAhead: Int
        get() = prefs.getInt("downloadAhead", 2)
        set(v) = prefs.edit().putInt("downloadAhead", v.coerceIn(1, 8)).apply()

    /** Max inferred tars waiting for upload. */
    var uploadAhead: Int
        get() = prefs.getInt("uploadAhead", 2)
        set(v) = prefs.edit().putInt("uploadAhead", v.coerceIn(1, 8)).apply()

    var stageDownloadEnabled: Boolean
        get() = prefs.getBoolean("stageDownload", false)
        set(v) = prefs.edit().putBoolean("stageDownload", v).apply()

    var stageInferenceEnabled: Boolean
        get() = prefs.getBoolean("stageInference", false)
        set(v) = prefs.edit().putBoolean("stageInference", v).apply()

    var stageUploadEnabled: Boolean
        get() = prefs.getBoolean("stageUpload", false)
        set(v) = prefs.edit().putBoolean("stageUpload", v).apply()

    var branch: String
        get() = prefs.getString("branch", "master")!!
        set(v) = prefs.edit().putString("branch", v).apply()

    val modelPath: File get() = File(dataRoot, "models/model.onnx")
    val modelPartPath: File get() = File(dataRoot, "models/model.onnx.part")
    val modelStatePath: File get() = File(dataRoot, "state/model.json")
    val manifestPath: File get() = File(dataRoot, "state/manifest.json")
    val stateDir: File get() = File(dataRoot, "state")
    val inDir: File get() = File(dataRoot, "in")
    val outDir: File get() = File(dataRoot, "out")
    val tmpDir: File get() = File(dataRoot, "tmp")

    fun datasetUrl(path: String): String =
        "https://www.modelscope.cn/datasets/$sourceRepo/resolve/${branch}/${path.trimStart('/')}"

    fun modelUrl(): String =
        "https://www.modelscope.cn/models/$modelRepo/resolve/${branch}/${modelFile}"
}
