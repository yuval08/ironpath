package com.ironpath.watch.walk

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.health.services.client.ExerciseUpdateCallback
import androidx.health.services.client.HealthServices
import androidx.health.services.client.MeasureCallback
import androidx.health.services.client.data.Availability
import androidx.health.services.client.data.DataPointContainer
import androidx.health.services.client.data.DataType
import androidx.health.services.client.data.DeltaDataType
import androidx.health.services.client.data.ExerciseConfig
import androidx.health.services.client.data.ExerciseLapSummary
import androidx.health.services.client.data.ExerciseTrackedStatus
import androidx.health.services.client.data.ExerciseType
import androidx.health.services.client.data.ExerciseUpdate
import com.google.common.util.concurrent.ListenableFuture

/** The runtime permission that guards the wrist heart-rate sensor on this Wear OS version. */
object HeartRatePermission {
    /** Wear OS 6 (API 36) moved heart rate to the granular health permission; earlier versions use BODY_SENSORS. */
    val name: String get() = if (Build.VERSION.SDK_INT >= 36) "android.permission.health.READ_HEART_RATE" else Manifest.permission.BODY_SENSORS
    fun granted(context: Context): Boolean = ContextCompat.checkSelfPermission(context, name) == PackageManager.PERMISSION_GRANTED
}

/**
 * Heart rate from the watch sensor through Health Services. An ExerciseClient walking session (no GPS, no auto
 * pause) keeps sampling with the screen off; when another app already runs an exercise, or the exercise cannot
 * start, it falls back to MeasureClient instead of ending the user's other session. Every failure is reported
 * through [Listener.onSensor] and the walk continues without heart rate (manual entry on the phone).
 */
class HeartRateMonitor(context: Context, private val listener: Listener) {
    interface Listener {
        fun onHeartRate(bpm: Double)
        /** "ok", "denied" or "unavailable". */
        fun onSensor(state: String)
    }

    private val app = context.applicationContext
    private val executor = ContextCompat.getMainExecutor(app)
    private val client by lazy { HealthServices.getClient(app) }
    private var mode: Mode = Mode.Off
    @Volatile private var stopped = false

    private enum class Mode { Off, Exercise, Measure }

    private val exerciseCallback = object : ExerciseUpdateCallback {
        override fun onExerciseUpdateReceived(update: ExerciseUpdate) {
            update.latestMetrics.getData(DataType.HEART_RATE_BPM).forEach { listener.onHeartRate(it.value) }
        }
        override fun onLapSummaryReceived(lapSummary: ExerciseLapSummary) = Unit
        override fun onRegistered() = Unit
        override fun onRegistrationFailed(throwable: Throwable) {
            android.util.Log.w(TAG, "Exercise updates unavailable; measuring instead", throwable)
            if (mode == Mode.Exercise) { end(); startMeasure() }
        }
        override fun onAvailabilityChanged(dataType: DataType<*, *>, availability: Availability) = Unit
    }

    private val measureCallback = object : MeasureCallback {
        override fun onAvailabilityChanged(dataType: DeltaDataType<*, *>, availability: Availability) = Unit
        override fun onDataReceived(data: DataPointContainer) {
            data.getData(DataType.HEART_RATE_BPM).forEach { listener.onHeartRate(it.value) }
        }
    }

    fun start() {
        stopped = false
        if (!HeartRatePermission.granted(app)) { listener.onSensor("denied"); return }
        try {
            val exercise = client.exerciseClient
            val info = exercise.getCurrentExerciseInfoAsync()
            info.onDone { current ->
                if (stopped) return@onDone
                // Never end an exercise the user runs in another app (e.g. Samsung Health): measure alongside it.
                if (current?.exerciseTrackedStatus == ExerciseTrackedStatus.OTHER_APP_IN_PROGRESS) { startMeasure(); return@onDone }
                // Our own exercise survived a process death (sticky restart): adopt it rather than start a second one.
                if (current?.exerciseTrackedStatus == ExerciseTrackedStatus.OWNED_EXERCISE_IN_PROGRESS) {
                    exercise.setUpdateCallback(executor, exerciseCallback)
                    mode = Mode.Exercise
                    listener.onSensor("ok")
                    return@onDone
                }
                val caps = exercise.getCapabilitiesAsync()
                caps.onDone { capabilities ->
                    if (stopped) return@onDone
                    val supported = runCatching {
                        capabilities!!.getExerciseTypeCapabilities(ExerciseType.WALKING).supportedDataTypes.contains(DataType.HEART_RATE_BPM)
                    }.getOrDefault(false)
                    if (!supported) { startMeasure(); return@onDone }
                    exercise.setUpdateCallback(executor, exerciseCallback)
                    val config = ExerciseConfig.builder(ExerciseType.WALKING).setDataTypes(setOf(DataType.HEART_RATE_BPM))
                        .setIsAutoPauseAndResumeEnabled(false).setIsGpsEnabled(false).build()
                    exercise.startExerciseAsync(config).onDone(onError = {
                        runCatching { exercise.clearUpdateCallbackAsync(exerciseCallback) }
                        startMeasure()
                    }) {
                        // Mark the exercise as ours BEFORE honouring a stop() that raced the start, or end() is a no-op
                        // and the sensor session outlives the walk.
                        mode = Mode.Exercise
                        if (stopped) { end(); return@onDone }
                        listener.onSensor("ok")
                    }
                }
            }
        } catch (error: Exception) {
            android.util.Log.w(TAG, "Health Services unavailable", error)
            startMeasure()
        }
    }

    private fun startMeasure() {
        if (stopped) return
        try {
            client.measureClient.registerMeasureCallback(DataType.HEART_RATE_BPM, executor, measureCallback)
            mode = Mode.Measure
            listener.onSensor("ok")
        } catch (error: Exception) {
            android.util.Log.w(TAG, "Heart rate sensor unavailable", error)
            mode = Mode.Off
            listener.onSensor(if (error is SecurityException) "denied" else "unavailable")
        }
    }

    fun pause() { if (mode == Mode.Exercise) runCatching { client.exerciseClient.pauseExerciseAsync() } }
    fun resume() { if (mode == Mode.Exercise) runCatching { client.exerciseClient.resumeExerciseAsync() } }

    fun stop() {
        stopped = true
        end()
    }

    private fun end() {
        when (mode) {
            Mode.Exercise -> runCatching {
                client.exerciseClient.endExerciseAsync()
                client.exerciseClient.clearUpdateCallbackAsync(exerciseCallback)
            }
            Mode.Measure -> runCatching { client.measureClient.unregisterMeasureCallbackAsync(DataType.HEART_RATE_BPM, measureCallback) }
            Mode.Off -> Unit
        }
        mode = Mode.Off
    }

    private fun <T> ListenableFuture<T>.onDone(onError: (Exception) -> Unit = { error ->
        android.util.Log.w(TAG, "Health Services call failed", error); startMeasure()
    }, block: (T?) -> Unit) {
        addListener({
            val value = try { get() } catch (error: Exception) { onError(error); return@addListener }
            block(value)
        }, executor)
    }

    companion object {
        private const val TAG = "IronpathHeartRate"

        /**
         * Ends an exercise this app still owns with no monitor attached: a walk finished or found ended before a
         * process-death restart created one. Never touches another app's exercise.
         */
        fun endOwnedExercise(context: Context) {
            try {
                val exercise = HealthServices.getClient(context.applicationContext).exerciseClient
                val info = exercise.getCurrentExerciseInfoAsync()
                info.addListener({
                    val current = runCatching { info.get() }.getOrNull() ?: return@addListener
                    if (current.exerciseTrackedStatus == ExerciseTrackedStatus.OWNED_EXERCISE_IN_PROGRESS)
                        runCatching { exercise.endExerciseAsync() }
                }, ContextCompat.getMainExecutor(context.applicationContext))
            } catch (error: Exception) {
                android.util.Log.w(TAG, "Could not check for an orphaned exercise", error)
            }
        }
    }
}
