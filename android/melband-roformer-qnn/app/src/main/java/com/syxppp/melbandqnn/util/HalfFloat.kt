package com.syxppp.melbandqnn.util

/** IEEE-754 binary16 conversion with round-to-nearest-even. */
object HalfFloat {
    fun floatToHalf(f: Float): Short {
        val bits = java.lang.Float.floatToIntBits(f)
        val sign = (bits ushr 16) and 0x8000
        var exp = (bits ushr 23) and 0xff
        var mant = bits and 0x7fffff
        if (exp == 0xff) {
            // Inf / NaN
            return (sign or 0x7c00 or (if (mant != 0) 0x200 else 0)).toShort()
        }
        var e = exp - 127 + 15
        if (e >= 0x1f) return (sign or 0x7c00).toShort() // overflow -> inf
        if (e <= 0) {
            if (e < -10) return sign.toShort()
            mant = mant or 0x800000
            val shift = 14 - e
            var m = mant ushr shift
            val rem = mant and ((1 shl shift) - 1)
            val halfway = 1 shl (shift - 1)
            if (rem > halfway || (rem == halfway && (m and 1) != 0)) m++
            return (sign or m).toShort()
        }
        var m = mant ushr 13
        val rem = mant and 0x1fff
        if (rem > 0x1000 || (rem == 0x1000 && (m and 1) != 0)) {
            m++
            if (m == 0x400) {
                m = 0
                e++
                if (e >= 0x1f) return (sign or 0x7c00).toShort()
            }
        }
        return (sign or (e shl 10) or m).toShort()
    }

    fun halfToFloat(h: Short): Float {
        val bits = h.toInt() and 0xffff
        val sign = (bits and 0x8000) shl 16
        val exp = (bits ushr 10) and 0x1f
        val mant = bits and 0x3ff
        return when {
            exp == 0 -> {
                if (mant == 0) java.lang.Float.intBitsToFloat(sign)
                else {
                    var m = mant
                    var e = -14
                    while ((m and 0x400) == 0) {
                        m = m shl 1
                        e--
                    }
                    m = m and 0x3ff
                    java.lang.Float.intBitsToFloat(sign or ((e + 127) shl 23) or (m shl 13))
                }
            }
            exp == 0x1f -> java.lang.Float.intBitsToFloat(sign or 0x7f800000 or (mant shl 13))
            else -> java.lang.Float.intBitsToFloat(sign or ((exp - 15 + 127) shl 23) or (mant shl 13))
        }
    }
}
