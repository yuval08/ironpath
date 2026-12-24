package com.ironpath.watch.state

import org.json.JSONObject

/**
 * A running (or just finished) interval walk on the watch. Time is measured on the uptime clock like the rest
 * timer, so it survives the app being closed; pauses are subtracted. After a reboot the uptime anchor is gone and
 * the wall clock is used instead (pauses before the reboot are still subtracted).
 */
data class WalkSession(
    val sessionId: String,
    val setId: String,
    val name: String,
    val plan: IntervalPlan,
    val startedElapsed: Long,
    val startedWall: Long,
    val boot: Int,
    val pausedAtElapsed: Long? = null,
    val pausedMs: Long = 0,
    val heartRate: HeartRateStats = HeartRateStats(),
    /** "ok", "denied" (permission refused) or "unavailable" (no sensor / Health Services error). */
    val sensor: String = "ok",
    /** Active ms when the walk ended (timeline done or Finish); null while it runs. */
    val endedActiveMs: Long? = null,
    /** Last transition the service announced (piece index), so a restart never buzzes twice. */
    val announcedPiece: Int = -1,
) {
    val paused get() = pausedAtElapsed != null && endedActiveMs == null
    val ended get() = endedActiveMs != null

    /**
     * Nothing can come of this walk any more: its workout is gone from the watch, or its step was completed some
     * other way after it ended. Keeping it would block the next walk.
     */
    fun obsolete(workout: Workout?): Boolean = workout?.sessionId != sessionId ||
        (ended && workout.steps.any { it.setId == setId && it.completed })

    fun activeMs(nowElapsed: Long, nowWall: Long, nowBoot: Int): Long {
        endedActiveMs?.let { return it }
        val raw = if (nowBoot == boot) (pausedAtElapsed ?: nowElapsed) - startedElapsed else nowWall - startedWall
        return (raw - pausedMs).coerceAtLeast(0)
    }

    fun position(nowElapsed: Long, nowWall: Long, nowBoot: Int): IntervalPosition =
        IntervalTimeline.position(plan, activeMs(nowElapsed, nowWall, nowBoot))

    fun pause(nowElapsed: Long): WalkSession = if (paused || ended) this else copy(pausedAtElapsed = nowElapsed)
    fun resume(nowElapsed: Long): WalkSession {
        val at = pausedAtElapsed ?: return this
        return copy(pausedAtElapsed = null, pausedMs = pausedMs + (nowElapsed - at).coerceAtLeast(0))
    }
    fun end(nowElapsed: Long, nowWall: Long, nowBoot: Int): WalkSession =
        if (ended) this else copy(endedActiveMs = minOf(activeMs(nowElapsed, nowWall, nowBoot), plan.totalSeconds * 1000L))

    /**
     * Lines this walk up with the phone's [clock]: same active time and same running/paused state. Unchanged (the
     * same object) while both agree within [DRIFT_MS], so small clock skew never makes the countdown jump. Heart
     * rate and the announced piece are kept.
     */
    fun alignTo(clock: WalkClock, nowElapsed: Long, nowWall: Long, nowBoot: Int): WalkSession {
        if (ended) return this
        val target = clock.activeAt(nowWall, plan.totalSeconds * 1000L)
        val local = activeMs(nowElapsed, nowWall, nowBoot)
        if (clock.running == !paused && kotlin.math.abs(target - local) <= DRIFT_MS) return this
        return copy(startedElapsed = nowElapsed - target, startedWall = nowWall - target, boot = nowBoot, pausedMs = 0,
            pausedAtElapsed = if (clock.running) null else nowElapsed)
    }

    /** The completing mutation's changes: duration actually walked plus the watch heart rate, when measured. */
    fun changes(): JSONObject = JSONObject()
        .put("durationSeconds", ((endedActiveMs ?: 0L) / 1000.0).let { Math.round(it).toDouble() })
        .put("avgHeartRate", heartRate.average ?: JSONObject.NULL)
        .put("maxHeartRate", heartRate.maxRounded ?: JSONObject.NULL)

    fun toJson(): JSONObject = JSONObject().put("sessionId", sessionId).put("setId", setId).put("name", name)
        .put("plan", JSONObject().put("warmUpSeconds", plan.warmUpSeconds).put("cycles", plan.cycles)
            .put("work", segment(plan.work)).put("recover", segment(plan.recover)).put("coolDownSeconds", plan.coolDownSeconds)
            .put("slowFirst", plan.slowFirst))
        .put("startedElapsed", startedElapsed).put("startedWall", startedWall).put("boot", boot)
        .put("pausedAtElapsed", pausedAtElapsed ?: JSONObject.NULL).put("pausedMs", pausedMs)
        .put("hr", JSONObject().put("samples", heartRate.samples).put("sum", heartRate.sum)
            .put("max", heartRate.max ?: JSONObject.NULL).put("latest", heartRate.latest ?: JSONObject.NULL))
        .put("sensor", sensor).put("endedActiveMs", endedActiveMs ?: JSONObject.NULL).put("announcedPiece", announcedPiece)

    companion object {
        /** As RestCoordinator.REANCHOR_DRIFT_MS. */
        const val DRIFT_MS = 1500L

        private fun segment(s: IntervalPlan.Segment) =
            JSONObject().put("seconds", s.seconds).put("label", s.label).put("rpeLow", s.rpeLow).put("rpeHigh", s.rpeHigh)

        fun fromJson(json: JSONObject): WalkSession? = try {
            val p = json.getJSONObject("plan")
            fun seg(key: String) = p.getJSONObject(key).let {
                IntervalPlan.Segment(it.getInt("seconds"), it.getString("label"), it.optDouble("rpeLow", 0.0), it.optDouble("rpeHigh", 0.0))
            }
            val hr = json.optJSONObject("hr") ?: JSONObject()
            WalkSession(
                sessionId = json.getString("sessionId"), setId = json.getString("setId"), name = json.optString("name"),
                plan = IntervalPlan(p.getInt("warmUpSeconds"), p.getInt("cycles"), seg("work"), seg("recover"), p.getInt("coolDownSeconds"),
                    p.optBoolean("slowFirst")),
                startedElapsed = json.getLong("startedElapsed"), startedWall = json.getLong("startedWall"), boot = json.getInt("boot"),
                pausedAtElapsed = if (json.isNull("pausedAtElapsed")) null else json.getLong("pausedAtElapsed"),
                pausedMs = json.optLong("pausedMs"),
                heartRate = HeartRateStats(hr.optInt("samples"), hr.optDouble("sum", 0.0),
                    if (hr.isNull("max")) null else hr.optDouble("max"), if (hr.isNull("latest")) null else hr.optDouble("latest")),
                sensor = json.optString("sensor", "ok"),
                endedActiveMs = if (json.isNull("endedActiveMs")) null else json.getLong("endedActiveMs"),
                announcedPiece = json.optInt("announcedPiece", -1),
            )
        } catch (_: Exception) { null }
    }
}
