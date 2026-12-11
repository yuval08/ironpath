package com.ironpath.watch.state

import kotlin.math.roundToInt

/** Running heart-rate summary for one walk. Zero and implausible readings (sensor warm-up, off-wrist) are ignored. */
data class HeartRateStats(val samples: Int = 0, val sum: Double = 0.0, val max: Double? = null, val latest: Double? = null) {
    fun add(bpm: Double): HeartRateStats {
        if (!bpm.isFinite() || bpm < MIN_BPM || bpm > MAX_BPM) return this
        return HeartRateStats(samples + 1, sum + bpm, maxOf(max ?: bpm, bpm), bpm)
    }
    /** Average rounded to whole bpm, as stored on the phone; null without samples. */
    val average: Double? get() = if (samples == 0) null else (sum / samples).roundToInt().toDouble()
    val maxRounded: Double? get() = max?.roundToInt()?.toDouble()

    companion object {
        const val MIN_BPM = 30.0
        const val MAX_BPM = 240.0
    }
}
