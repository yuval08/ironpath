package com.ironpath.watch

import android.content.Context
import android.media.AudioAttributes
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import com.ironpath.watch.state.HoldTimer

/** Rest-end waveform (only `RestRuntime.deliver()` calls it, after a successful claim) and interval walk transitions. */
object Haptics {
    // Two short buzzes and one long, about 1 s (UI spec §5.5).
    private val TIMINGS = longArrayOf(0, 200, 100, 200, 100, 400)
    private val AMPLITUDES = intArrayOf(0, 255, 0, 255, 0, 255)

    /** Returns true when the vibration was requested (not proof it was felt). */
    fun restEnd(context: Context): Boolean = play(context, TIMINGS, AMPLITUDES)

    /**
     * Interval walk transitions, strong enough to feel while walking: three long pulses into a fast segment,
     * two into recovery, one into warm-up/cool-down, and a long triple at the end.
     */
    fun walkTransition(context: Context, kind: String?): Boolean = when (kind) {
        "work" -> play(context, longArrayOf(0, 400, 150, 400, 150, 400), intArrayOf(0, 255, 0, 255, 0, 255))
        "recover" -> play(context, longArrayOf(0, 400, 200, 400), intArrayOf(0, 255, 0, 255))
        null -> play(context, longArrayOf(0, 700, 200, 700, 200, 700), intArrayOf(0, 255, 0, 255, 0, 255))
        else -> play(context, longArrayOf(0, 600), intArrayOf(0, 255))
    }

    /** Hold timer: one buzz to start, a light tick at the bottom of the range, two long buzzes to stop. */
    fun hold(context: Context, cue: HoldTimer.Cue): Boolean = when (cue) {
        HoldTimer.Cue.Start -> play(context, longArrayOf(0, 350), intArrayOf(0, 255))
        HoldTimer.Cue.Low -> play(context, longArrayOf(0, 120), intArrayOf(0, 180))
        HoldTimer.Cue.End -> play(context, longArrayOf(0, 500, 150, 500), intArrayOf(0, 255, 0, 255))
    }

    private fun play(context: Context, timings: LongArray, amplitudes: IntArray): Boolean {
        val vibrator = context.getSystemService(Vibrator::class.java) ?: return false
        if (!vibrator.hasVibrator()) return false
        val effect = VibrationEffect.createWaveform(timings, amplitudes, -1)
        // Alarm usage (default) keeps Bedtime/DND from silencing a rest the user started.
        val alarm = WatchPrefs(context).alertInDnd
        if (Build.VERSION.SDK_INT >= 33) vibrator.vibrate(effect, VibrationAttributes.Builder()
            .setUsage(if (alarm) VibrationAttributes.USAGE_ALARM else VibrationAttributes.USAGE_NOTIFICATION).build())
        else @Suppress("DEPRECATION") vibrator.vibrate(effect, AudioAttributes.Builder()
            .setUsage(if (alarm) AudioAttributes.USAGE_ALARM else AudioAttributes.USAGE_NOTIFICATION).build())
        return true
    }
}
