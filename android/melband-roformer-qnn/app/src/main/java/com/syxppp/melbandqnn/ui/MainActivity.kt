package com.syxppp.melbandqnn.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.LayoutInflater
import android.view.WindowManager
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.progressindicator.LinearProgressIndicator
import com.google.android.material.button.MaterialButton
import com.syxppp.melbandqnn.R
import com.syxppp.melbandqnn.Settings
import com.syxppp.melbandqnn.pipeline.PipelineService
import com.syxppp.melbandqnn.pipeline.PipelineState
import com.syxppp.melbandqnn.pipeline.StageUi
import com.syxppp.melbandqnn.pipeline.UiState
import com.syxppp.melbandqnn.util.Logx
import com.syxppp.melbandqnn.util.TimeFmt
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var modelStatus: TextView
    private lateinit var modelProgress: LinearProgressIndicator

    private lateinit var dlStatus: TextView
    private lateinit var dlLine: TextView
    private lateinit var dlProgress: LinearProgressIndicator
    private lateinit var dlDetail: TextView
    private lateinit var dlButton: MaterialButton

    private lateinit var infStatus: TextView
    private lateinit var infLine: TextView
    private lateinit var infProgress: LinearProgressIndicator
    private lateinit var infDetail: TextView
    private lateinit var infButton: MaterialButton

    private lateinit var upStatus: TextView
    private lateinit var upLine: TextView
    private lateinit var upProgress: LinearProgressIndicator
    private lateinit var upDetail: TextView
    private lateinit var upButton: MaterialButton

    private lateinit var logText: TextView

    private val importModel = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            runCatching {
                contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            PipelineService.importModel(this, uri)
        }
    }

    private val requestNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        modelStatus = findViewById(R.id.modelStatus)
        modelProgress = findViewById(R.id.modelProgress)
        dlStatus = findViewById(R.id.dlStatus)
        dlLine = findViewById(R.id.dlLine)
        dlProgress = findViewById(R.id.dlProgress)
        dlDetail = findViewById(R.id.dlDetail)
        dlButton = findViewById(R.id.dlButton)
        infStatus = findViewById(R.id.infStatus)
        infLine = findViewById(R.id.infLine)
        infProgress = findViewById(R.id.infProgress)
        infDetail = findViewById(R.id.infDetail)
        infButton = findViewById(R.id.infButton)
        upStatus = findViewById(R.id.upStatus)
        upLine = findViewById(R.id.upLine)
        upProgress = findViewById(R.id.upProgress)
        upDetail = findViewById(R.id.upDetail)
        upButton = findViewById(R.id.upButton)
        logText = findViewById(R.id.logText)

        findViewById<MaterialButton>(R.id.btnModelDownload).setOnClickListener {
            PipelineService.downloadModel(this)
        }
        findViewById<MaterialButton>(R.id.btnModelImport).setOnClickListener {
            importModel.launch(arrayOf("application/octet-stream", "*/*"))
        }
        findViewById<MaterialButton>(R.id.btnSelfTest).setOnClickListener {
            PipelineService.selfTest(this)
        }
        findViewById<MaterialButton>(R.id.btnSettings).setOnClickListener { showSettings() }
        findViewById<MaterialButton>(R.id.btnStartAll).setOnClickListener {
            PipelineService.setAll(this, true)
        }
        findViewById<MaterialButton>(R.id.btnPauseAll).setOnClickListener {
            PipelineService.setAll(this, false)
        }

        dlButton.setOnClickListener {
            PipelineService.setStage(this, PipelineService.STAGE_DOWNLOAD, !Settings.stageDownloadEnabled)
        }
        infButton.setOnClickListener {
            PipelineService.setStage(this, PipelineService.STAGE_INFERENCE, !Settings.stageInferenceEnabled)
        }
        upButton.setOnClickListener {
            PipelineService.setStage(this, PipelineService.STAGE_UPLOAD, !Settings.stageUploadEnabled)
        }

        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }

        PipelineService.ensureStarted(this)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    PipelineState.flow.collect { render(it) }
                }
                launch {
                    Logx.flow.collect { text ->
                        logText.text = text
                    }
                }
            }
        }
    }

    private fun render(ui: UiState) {
        modelStatus.text = ui.modelText
        if (ui.modelProgress != null) {
            modelProgress.visibility = android.view.View.VISIBLE
            modelProgress.isIndeterminate = false
            modelProgress.progress = (ui.modelProgress * 1000).toInt()
        } else {
            modelProgress.visibility = android.view.View.GONE
        }

        bindStage(ui.download, dlStatus, dlLine, dlProgress, dlDetail, dlButton)
        bindStage(ui.inference, infStatus, infLine, infProgress, infDetail, infButton)
        bindStage(ui.upload, upStatus, upLine, upProgress, upDetail, upButton)
    }

    private fun bindStage(
        stage: StageUi,
        status: TextView,
        line: TextView,
        bar: LinearProgressIndicator,
        detail: TextView,
        button: MaterialButton,
    ) {
        val state = when {
            stage.error != null -> "错误"
            stage.enabled && stage.running -> "运行中"
            stage.enabled -> "等待中"
            else -> "已暂停"
        }
        status.text = state
        status.setTextColor(
            ContextCompat.getColor(
                this,
                when {
                    stage.error != null -> R.color.error
                    stage.enabled && stage.running -> R.color.accent
                    else -> R.color.text_dim
                }
            )
        )
        button.text = if (stage.enabled) "暂停" else "开始"
        line.text = buildString {
            append("${stage.done}/${stage.total}")
            if (stage.total > 0) append(" · ${TimeFmt.percent(stage.done.toLong(), stage.total.toLong())}")
            append(" · ${stage.speed}")
            append(" · 当前 tar ETA ${stage.eta}")
        }
        if (stage.currentTotal > 0) {
            bar.isIndeterminate = false
            bar.progress = ((stage.currentDone.toFloat() / stage.currentTotal) * 1000).toInt().coerceIn(0, 1000)
        } else {
            bar.isIndeterminate = false
            bar.progress = if (stage.total > 0) (stage.done * 1000 / stage.total) else 0
        }
        val extra = buildString {
            if (!stage.currentName.isNullOrBlank()) append("${stage.currentName} · ")
            if (stage.detail.isNotBlank()) append(stage.detail)
            if (stage.error != null) append(" · ${stage.error}")
        }
        detail.text = extra
        detail.setTextColor(
            ContextCompat.getColor(this, if (stage.error != null) R.color.error else R.color.text_dim)
        )
    }

    private fun showSettings() {
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_settings, null)
        val target = view.findViewById<android.widget.EditText>(R.id.editTargetRepo)
        val modelRepo = view.findViewById<android.widget.EditText>(R.id.editModelRepo)
        val modelFile = view.findViewById<android.widget.EditText>(R.id.editModelFile)
        val token = view.findViewById<android.widget.EditText>(R.id.editToken)
        val npu = view.findViewById<com.google.android.material.switchmaterial.SwitchMaterial>(R.id.switchNpu)
        val del = view.findViewById<com.google.android.material.switchmaterial.SwitchMaterial>(R.id.switchDeleteOutput)
        val ahead = view.findViewById<android.widget.EditText>(R.id.editAhead)

        target.setText(Settings.targetRepo)
        modelRepo.setText(Settings.modelRepo)
        modelFile.setText(Settings.modelFile)
        token.setText(Settings.token)
        npu.isChecked = Settings.useNpu
        del.isChecked = Settings.deleteOutputAfterUpload
        ahead.setText(Settings.downloadAhead.toString())

        MaterialAlertDialogBuilder(this)
            .setTitle("设置")
            .setView(view)
            .setPositiveButton("保存") { _, _ ->
                Settings.targetRepo = target.text.toString().trim().ifBlank { Settings.targetRepo }
                Settings.modelRepo = modelRepo.text.toString().trim().ifBlank { Settings.modelRepo }
                Settings.modelFile = modelFile.text.toString().trim().ifBlank { Settings.modelFile }
                Settings.token = token.text.toString().trim().ifBlank { Settings.DEFAULT_TOKEN }
                Settings.useNpu = npu.isChecked
                Settings.deleteOutputAfterUpload = del.isChecked
                Settings.downloadAhead = ahead.text.toString().toIntOrNull() ?: Settings.downloadAhead
                PipelineService.refreshSettings(this)
            }
            .setNegativeButton("取消", null)
            .show()
    }
}
