package com.syxppp.melbandqnn.pipeline

import com.syxppp.melbandqnn.model.ShardState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

data class StageUi(
    val enabled: Boolean = false,
    val running: Boolean = false,
    val done: Int = 0,
    val total: Int = 0,
    val currentName: String? = null,
    val currentDone: Long = 0,
    val currentTotal: Long = 0,
    val speed: String = "--",
    val eta: String = "--:--",
    val detail: String = "",
    val error: String? = null,
)

data class UiState(
    val modelReady: Boolean = false,
    val modelText: String = "模型未就绪",
    val modelProgress: Float? = null,
    val download: StageUi = StageUi(),
    val inference: StageUi = StageUi(),
    val upload: StageUi = StageUi(),
    val shards: List<ShardState> = emptyList(),
    val diskFree: Long = 0,
)

object PipelineState {
    val flow = MutableStateFlow(UiState())

    fun init() {
        flow.value = UiState()
    }

    fun update(block: (UiState) -> UiState) = flow.update(block)
}
