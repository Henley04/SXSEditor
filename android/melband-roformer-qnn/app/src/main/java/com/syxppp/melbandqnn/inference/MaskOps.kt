package com.syxppp.melbandqnn.inference

/** Scatter-averaging of the band-grouped masks and complex multiplication. */
class MaskOps(private val spec: ModelSpec) {

    fun average(masks: FloatArray, sumRe: FloatArray, sumIm: FloatArray) {
        java.util.Arrays.fill(sumRe, 0f)
        java.util.Arrays.fill(sumIm, 0f)
        var src = 0
        for (k in 0 until spec.inputRows) {
            val row = spec.freqIndices[k]
            val base = row * spec.frames * 2
            for (t in 0 until spec.frames) {
                sumRe[base + t * 2] += masks[src++]
                sumIm[base + t * 2] += masks[src++]
            }
        }
    }

    fun apply(
        c: Int,
        stftRe: FloatArray,
        stftIm: FloatArray,
        sumRe: FloatArray,
        sumIm: FloatArray,
        outRe: FloatArray,
        outIm: FloatArray,
    ) {
        for (f in 0 until spec.freqBins) {
            val row = f * 2 + c
            val cnt = spec.numBandsPerFreq[row].coerceAtLeast(1).toFloat()
            val base = row * spec.frames * 2
            val zero = spec.zeroDc && c == 0 && f == 0
            for (t in 0 until spec.frames) {
                val idx = f * spec.frames + t
                if (zero) {
                    outRe[idx] = 0f
                    outIm[idx] = 0f
                } else {
                    val mr = sumRe[base + t * 2] / cnt
                    val mi = sumIm[base + t * 2] / cnt
                    val r = stftRe[idx]
                    val i = stftIm[idx]
                    outRe[idx] = r * mr - i * mi
                    outIm[idx] = r * mi + i * mr
                }
            }
        }
    }
}
