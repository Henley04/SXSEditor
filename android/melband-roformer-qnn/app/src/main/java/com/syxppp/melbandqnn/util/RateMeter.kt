package com.syxppp.melbandqnn.util

/** Sliding-window throughput meter (bytes or samples per second). */
class RateMeter(private val windowMs: Long = 6000) {
    private val times = ArrayDeque<Long>()
    private val values = ArrayDeque<Long>()

    @Synchronized
    fun reset(value: Long) {
        times.clear()
        values.clear()
        times.addLast(System.currentTimeMillis())
        values.addLast(value)
    }

    @Synchronized
    fun update(value: Long) {
        val now = System.currentTimeMillis()
        times.addLast(now)
        values.addLast(value)
        while (times.size > 2 && now - times.first() > windowMs) {
            times.removeFirst()
            values.removeFirst()
        }
    }

    @Synchronized
    fun rate(): Double {
        if (times.size < 2) return 0.0
        val dt = (times.last() - times.first()) / 1000.0
        if (dt <= 0.0) return 0.0
        val dv = (values.last() - values.first()).toDouble()
        return (dv / dt).coerceAtLeast(0.0)
    }
}
