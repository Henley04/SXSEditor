package com.syxppp.melbandqnn

import com.syxppp.melbandqnn.inference.MaskOps
import com.syxppp.melbandqnn.inference.ModelSpec
import org.junit.Assert.assertEquals
import org.junit.Test

class MaskOpsTest {

    private fun spec(): ModelSpec = ModelSpec(
        sampleRate = 44100,
        channels = 2,
        nFft = 2048,
        hopLength = 441,
        winLength = 2048,
        chunkSamples = 88200,
        frames = 1,
        freqBins = 1,
        numBands = 2,
        inputRows = 3,
        inputDim = 6,
        bandDims = intArrayOf(8, 4),
        freqIndices = intArrayOf(0, 1, 0),
        numBandsPerFreq = intArrayOf(2, 1),
        zeroDc = true,
        inputName = "x",
        outputName = "masks",
    )

    @Test
    fun averagesOverlappingBands() {
        val s = spec()
        val ops = MaskOps(s)
        // frames=1: k0=(2,0), k1=(3,0), k2=(4,0)
        val masks = floatArrayOf(2f, 0f, 3f, 0f, 4f, 0f)
        val sumRe = FloatArray(2 * 2 * 1)
        val sumIm = FloatArray(2 * 2 * 1)
        ops.average(masks, sumRe, sumIm)
        // row 0 (f0,c0) = 2 + 4 = 6, row 1 (f0,c1) = 3
        assertEquals(6f, sumRe[0], 1e-6f)
        assertEquals(0f, sumIm[0], 1e-6f)
        assertEquals(3f, sumRe[2], 1e-6f)
    }

    @Test
    fun appliesComplexMaskAndZeroesDc() {
        val s = spec()
        val ops = MaskOps(s)
        val masks = floatArrayOf(2f, 0f, 3f, 0f, 4f, 0f)
        val sumRe = FloatArray(4)
        val sumIm = FloatArray(4)
        ops.average(masks, sumRe, sumIm)

        val stftRe0 = floatArrayOf(1f)
        val stftIm0 = floatArrayOf(1f)
        val outRe = FloatArray(1)
        val outIm = FloatArray(1)

        // channel 0 (DC) is zeroed
        ops.apply(0, stftRe0, stftIm0, sumRe, sumIm, outRe, outIm)
        assertEquals(0f, outRe[0], 1e-6f)
        assertEquals(0f, outIm[0], 1e-6f)

        // channel 1 uses mask 3+0i
        ops.apply(1, floatArrayOf(2f), floatArrayOf(3f), sumRe, sumIm, outRe, outIm)
        assertEquals(6f, outRe[0], 1e-6f)
        assertEquals(9f, outIm[0], 1e-6f)
    }

    @Test
    fun complexMultiplication() {
        val s = spec().copy(frames = 1)
        val ops = MaskOps(s)
        val sumRe = FloatArray(4)
        val sumIm = FloatArray(4)
        sumRe[2] = 0f
        sumIm[2] = 1f // mask = i on channel 1
        val outRe = FloatArray(1)
        val outIm = FloatArray(1)
        ops.apply(1, floatArrayOf(2f), floatArrayOf(3f), sumRe, sumIm, outRe, outIm)
        // (2+3i) * i = -3 + 2i
        assertEquals(-3f, outRe[0], 1e-6f)
        assertEquals(2f, outIm[0], 1e-6f)
    }
}
