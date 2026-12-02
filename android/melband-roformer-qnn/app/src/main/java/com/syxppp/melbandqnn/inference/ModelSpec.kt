package com.syxppp.melbandqnn.inference

import android.content.Context
import org.json.JSONObject

/** Contract of the exported Mel-Band RoFormer graph + DSP tables. */
data class ModelSpec(
    val sampleRate: Int,
    val channels: Int,
    val nFft: Int,
    val hopLength: Int,
    val winLength: Int,
    val chunkSamples: Int,
    val frames: Int,
    val freqBins: Int,
    val numBands: Int,
    val inputRows: Int,
    val inputDim: Int,
    val bandDims: IntArray,
    val freqIndices: IntArray,
    val numBandsPerFreq: IntArray,
    val zeroDc: Boolean,
    val inputName: String,
    val outputName: String,
) {
    companion object {
        fun load(context: Context): ModelSpec {
            val text = context.assets.open("model_spec.json").bufferedReader().use { it.readText() }
            val o = JSONObject(text)
            return ModelSpec(
                sampleRate = o.getInt("sample_rate"),
                channels = o.getInt("channels"),
                nFft = o.getInt("n_fft"),
                hopLength = o.getInt("hop_length"),
                winLength = o.getInt("win_length"),
                chunkSamples = o.getInt("chunk_samples"),
                frames = o.getInt("frames"),
                freqBins = o.getInt("freq_bins"),
                numBands = o.getInt("num_bands"),
                inputRows = o.getInt("input_rows"),
                inputDim = o.getInt("input_dim"),
                bandDims = o.getJSONArray("band_dims").toIntArray(),
                freqIndices = o.getJSONArray("freq_indices").toIntArray(),
                numBandsPerFreq = o.getJSONArray("num_bands_per_freq").toIntArray(),
                zeroDc = o.optBoolean("zero_dc", true),
                inputName = o.optString("input_name", "x"),
                outputName = o.optString("output_name", "masks"),
            )
        }

        private fun org.json.JSONArray.toIntArray(): IntArray {
            val a = IntArray(length())
            for (i in 0 until length()) a[i] = getInt(i)
            return a
        }
    }
}
