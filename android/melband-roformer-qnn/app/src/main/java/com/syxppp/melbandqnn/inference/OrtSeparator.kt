package com.syxppp.melbandqnn.inference

import ai.onnxruntime.OnnxJavaType
import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import ai.onnxruntime.TensorInfo
import com.syxppp.melbandqnn.util.HalfFloat
import com.syxppp.melbandqnn.util.Logx
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import kotlin.math.min

/**
 * Runs the mask network through ONNX Runtime.  When [useNpu] is set the QNN
 * execution provider targets the Hexagon HTP; unsupported nodes stay on CPU and
 * a failed session falls back to CPU entirely.
 */
class OrtSeparator(
    modelPath: File,
    private val spec: ModelSpec,
    useNpu: Boolean,
    cacheDir: File,
    nativeLibDir: String? = null,
) : AutoCloseable {

    private val env: OrtEnvironment = OrtEnvironment.getEnvironment()
    private val session: OrtSession
    var backend: String = "CPU"
        private set

    private val halfInput: Boolean
    private val frames = spec.frames
    private val elements = frames * spec.inputDim
    private val floatBuffer: FloatBuffer?
    private val halfBuffer: ByteBuffer?
    val masks: FloatArray = FloatArray(spec.inputRows * frames * 2)

    init {
        var created: OrtSession? = null
        if (useNpu) {
            nativeLibDir?.let { dir ->
                // QNN loads the HTP skel libraries from the extracted native lib dir.
                runCatching { android.system.Os.setenv("ADSP_LIBRARY_PATH", dir, true) }
            }
            created = runCatching {
                val opts = OrtSession.SessionOptions()
                opts.setIntraOpNumThreads(min(4, Runtime.getRuntime().availableProcessors()))
                cacheDir.mkdirs()
                val modelTag = "${modelPath.length()}_${modelPath.lastModified()}"
                opts.addQnn(
                    mapOf(
                        "backend_path" to "libQnnHtp.so",
                        "htp_performance_mode" to "burst",
                        "enable_htp_fp16_precision" to "1",
                        "qnn_context_cache_enable" to "1",
                        "qnn_context_cache_path" to File(cacheDir, "melband_qnn_$modelTag.bin").absolutePath,
                        "offload_graph_io_quantization" to "0",
                    )
                )
                val s = env.createSession(modelPath.absolutePath, opts)
                backend = "QNN/HTP"
                s
            }.onFailure {
                Logx.e("QNN", "QNN session failed, falling back to CPU", it)
            }.getOrNull()
        }
        if (created == null) {
            val cpu = OrtSession.SessionOptions()
            cpu.setIntraOpNumThreads(min(4, Runtime.getRuntime().availableProcessors()))
            cpu.setInterOpNumThreads(1)
            created = env.createSession(modelPath.absolutePath, cpu)
            backend = "CPU"
        }
        session = created

        val info = session.inputInfo[spec.inputName]?.info as? TensorInfo
            ?: throw IllegalStateException("model has no input ${spec.inputName}")
        halfInput = info.type == OnnxJavaType.FLOAT16
        if (halfInput) {
            floatBuffer = null
            halfBuffer = ByteBuffer.allocateDirect(elements * 2).order(ByteOrder.LITTLE_ENDIAN)
        } else {
            halfBuffer = null
            floatBuffer = ByteBuffer.allocateDirect(elements * 4).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
        }
        Logx.i("Model", "session ready backend=$backend inputType=${info.type} shape=${info.shape.contentToString()}")
    }

    /** @param input [frames * inputDim] normalized real/imag values. */
    fun run(input: FloatArray): FloatArray {
        require(input.size == elements)
        val shape = longArrayOf(1, frames.toLong(), spec.inputDim.toLong())
        var tensor: OnnxTensor? = null
        var result: OrtSession.Result? = null
        try {
            if (halfInput) {
                val b = halfBuffer!!
                b.clear()
                for (v in input) b.putShort(HalfFloat.floatToHalf(v))
                b.rewind()
                tensor = OnnxTensor.createTensor(env, b, shape, OnnxJavaType.FLOAT16)
            } else {
                val f = floatBuffer!!
                f.clear()
                f.put(input)
                f.rewind()
                tensor = OnnxTensor.createTensor(env, f, shape)
            }
            result = session.run(mapOf(spec.inputName to tensor))
            val out = result.get(0) as OnnxTensor
            val outInfo = out.info as TensorInfo
            if (outInfo.type == OnnxJavaType.FLOAT16) {
                val bb = out.byteBuffer.order(ByteOrder.LITTLE_ENDIAN)
                val n = min(masks.size, bb.remaining() / 2)
                for (i in 0 until n) masks[i] = HalfFloat.halfToFloat(bb.getShort())
            } else {
                val fb = out.floatBuffer
                val n = min(masks.size, fb.remaining())
                fb.get(masks, 0, n)
            }
            return masks
        } finally {
            result?.close()
            tensor?.close()
        }
    }

    override fun close() {
        runCatching { session.close() }
    }
}
