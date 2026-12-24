package com.ironpath.watch.state

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Protocol 3 on the watch: parsing, pre-fill, interval timeline, heart-rate stats and the walk session. */
class Phase4StateTest {
    private val plan = IntervalPlan(300, 5, IntervalPlan.Segment(180, "Fast", 7.0, 8.0),
        IntervalPlan.Segment(180, "Recovery", 3.0, 4.0), 300)

    private fun base(id: String, style: String = "reps") = JSONObject()
        .put("setId", id).put("prescriptionId", id).put("exerciseId", id).put("name", id).put("setNumber", 1)
        .put("workingNumber", 1).put("workingTotal", 1).put("isWarmUp", false).put("entryStyle", style).put("loadType", "machine")
        .put("unit", "lb").put("target", "8-12").put("recommendedWeight", 100).put("band", JSONObject.NULL).put("restAfter", 120)
        .put("supported", true).put("slot", JSONObject.NULL).put("group", 0).put("bandLabel", JSONObject.NULL).put("review", false)

    private fun view(vararg steps: JSONObject, pendingDrop: String? = null) = JSONObject().put("phase", "active").put("mode", "shared")
        .put("syncState", "synced").put("peer", JSONObject().put("protocol", 2).put("ext", true))
        .put("workout", JSONObject().put("epoch", "e").put("sessionId", "s").put("title", "Full A").put("revision", 1)
            .put("steps", JSONArray(steps.toList())))
        .put("pendingDrop", pendingDrop ?: JSONObject.NULL).put("conflicts", JSONArray())

    @Test fun parsesStepExtensionsAndPendingDrop() {
        val drop = base("press").put("drop", JSONObject().put("drops", 1).put("reductionPercent", 25).put("repsLow", 8)
            .put("repsHigh", 12).put("targetRir", 1).put("weight", 75))
            .put("actual", JSONObject().put("completed", true).put("reps", 10).put("weight", 100).put("dropCompleted", false)
                .put("dropReps", JSONObject.NULL).put("dropWeight", JSONObject.NULL))
        val ramp = base("ramp").put("isWarmUp", true).put("ramp", JSONObject().put("reps", 12).put("percent", 40)
            .put("note", JSONObject.NULL).put("weight", 40)).put("actual", JSONObject().put("completed", false))
        val plank = base("plank", "timePerSide").put("loadType", "bodyweight").put("timed", JSONObject().put("low", 30).put("high", 45))
            .put("actual", JSONObject().put("completed", false).put("durationLeft", 35).put("durationRight", JSONObject.NULL))
        val walk = base("walk", "intervals").put("intervals", JSONObject().put("warmUpSeconds", 300).put("cycles", 5)
            .put("work", JSONObject().put("seconds", 180).put("label", "Fast").put("rpeLow", 7).put("rpeHigh", 8))
            .put("recover", JSONObject().put("seconds", 180).put("label", "Recovery").put("rpeLow", 3).put("rpeHigh", 4))
            .put("coolDownSeconds", 300)).put("actual", JSONObject().put("completed", false))
        val snapshot = SnapshotParser.parse(view(drop, ramp, plank, walk, pendingDrop = "press"))
        assertTrue(snapshot.peer.ext)
        assertEquals("press", snapshot.pendingDrop)
        val (press, warm, hold, interval) = snapshot.steps
        assertTrue(press.dropPending)
        assertEquals(DropPlan(1, 25.0, 8, 12, 1.0, 75.0), press.drop)
        assertEquals(RampPlan(12, 40.0, null, 40.0), warm.ramp)
        assertEquals(listOf(Field.DurationLeft, Field.DurationRight), hold.fields)
        assertEquals(35.0, hold.actual.durationLeft)
        assertTrue(interval.walk)
        assertEquals(plan, interval.intervals)
        assertEquals(emptyList<Field>(), interval.fields)
        assertEquals("press", WatchUiState(snapshot = snapshot).currentStep?.setId)
    }

    @Test fun plainV2StepsHaveNoExtensions() {
        val snapshot = SnapshotParser.parse(view(base("a").put("actual", JSONObject().put("completed", false))))
        val step = snapshot.steps.single()
        assertNull(step.drop); assertNull(step.ramp); assertNull(step.timed); assertNull(step.intervals)
        assertFalse(step.dropPending)
        assertNull(snapshot.pendingDrop)
    }

    @Test fun prefillUsesRampTimedAndDropPlans() {
        val ramp = step("r", warmUp = true, load = "machine", unit = "lb").copy(ramp = RampPlan(12, 40.0, null, 40.0))
        assertEquals(12.0, Prefill.value(Field.Reps, ramp, listOf(ramp)))
        assertEquals(40.0, Prefill.value(Field.Weight, ramp, listOf(ramp)))
        val hold = step("h", style = "timePerSide", load = "bodyweight").copy(timed = TimedPlan(30, 45))
        assertEquals(mapOf(Field.DurationLeft to 30.0, Field.DurationRight to 30.0), Prefill.values(hold, listOf(hold)))
        // A loaded carry logs its weight next to the two sides, as on the phone.
        val carry = hold.copy(loadType = "dumbbell")
        assertEquals(listOf(Field.DurationLeft, Field.DurationRight, Field.Weight), carry.fields)
        assertEquals(60.0, Prefill.value(Field.Weight, carry, listOf(carry)))
        val logged = step("d", completed = true, weight = 102.5, load = "machine", unit = "kg")
            .copy(drop = DropPlan(1, 25.0, 8, 12, 1.0, 75.0))
        // 102.5 × 0.75 = 76.875 → nearest 2.5 kg machine step.
        assertEquals(mapOf(Field.DropReps to 8.0, Field.DropWeight to 77.5), Prefill.dropValues(logged, listOf(logged)))
        val unlogged = logged.copy(actual = SetValues())
        assertEquals(75.0, Prefill.dropWeight(unlogged))
    }

    @Test fun formatsRampDropAndSeconds() {
        assertEquals("12 reps @ 40% ≈ 40 lb", Format.ramp(RampPlan(12, 40.0, null, 40.0), "lb"))
        assertEquals("6 reps", Format.ramp(RampPlan(6, null, null, null), "kg"))
        assertEquals("Light set", Format.ramp(RampPlan(null, null, "One light preparation set.", null), "kg"))
        assertEquals("Drop −25% · 8–12 reps", Format.drop(DropPlan(1, 25.0, 8, 12, 1.0, null)))
        assertEquals("45s", Format.seconds(45.0))
        assertEquals("1:05", Format.seconds(65.0))
        assertEquals("0s", Format.seconds(0.0))
    }

    @Test fun secondsPickerKeepsOffGridValues() {
        val options = LoadSteps.secondsOptions(37.0)
        assertTrue(37.0 in options)
        assertEquals(600.0, options.last(), 0.0)
        assertEquals(LoadSteps.secondsOptions(null), LoadSteps.options(Field.DurationLeft, step("x"), null))
    }

    @Test fun intervalTimelineWalksThroughEveryPiece() {
        assertEquals(12, plan.pieces.size)
        assertEquals(2400, plan.totalSeconds)
        val start = IntervalTimeline.position(plan, 0)
        assertEquals("Warm-up", start.piece?.title(5))
        assertEquals(300_000, start.pieceRemainingMs)
        assertEquals(2_400_000, start.totalRemainingMs)
        assertEquals("Fast 1 of 5", start.next?.title(5))
        val fast = IntervalTimeline.position(plan, 300_000)
        assertEquals(IntervalPlan.Kind.Work, fast.piece?.kind)
        assertEquals("RPE 7–8", fast.piece?.rpe)
        val recovery = IntervalTimeline.position(plan, 300_000 + 180_000 + 1_000)
        assertEquals("Recovery 1 of 5", recovery.piece?.title(5))
        assertEquals(179_000, recovery.pieceRemainingMs)
        val cool = IntervalTimeline.position(plan, 2_400_000 - 1)
        assertEquals(IntervalPlan.Kind.CoolDown, cool.piece?.kind)
        assertNull(cool.next)
        assertTrue(IntervalTimeline.position(plan, 2_400_000).finished)
        assertEquals(300_000L, IntervalTimeline.nextBoundary(plan, 0))
        assertNull(IntervalTimeline.nextBoundary(plan, 2_400_000))
        val noWarmUp = plan.copy(warmUpSeconds = 0, coolDownSeconds = 0)
        assertEquals(IntervalPlan.Kind.Work, IntervalTimeline.position(noWarmUp, 0).piece?.kind)
    }

    @Test fun slowFirstWalksStartSlowAndSurviveARestart() {
        val slow = plan.copy(warmUpSeconds = 0, slowFirst = true)
        assertEquals(listOf("Recovery 1 of 5", "Fast 1 of 5", "Recovery 2 of 5"), slow.pieces.take(3).map { it.title(5) })
        assertEquals(35 * 60, slow.totalSeconds)
        val walk = WalkSession("s", "walk", "Walk", slow, startedElapsed = 1, startedWall = 2, boot = 3)
        assertEquals(walk, WalkSession.fromJson(walk.toJson()))
    }

    @Test fun parsesHintsEffortAndSlowFirst() {
        val press = base("press").put("actual", JSONObject().put("completed", false).put("rir", 2))
            .put("hint", JSONObject().put("weight", 67.5).put("reps", 7).put("repsLeft", JSONObject.NULL).put("effort", "rir"))
        val step = SnapshotParser.parse(view(press)).steps.single()
        assertEquals(SetValues(weight = 67.5, reps = 7.0), step.hint)
        assertEquals(listOf(Field.Reps, Field.Weight, Field.Rir), step.fields)
        assertEquals(2.0, Prefill.value(Field.Rir, step, listOf(step)))
        val rpe = SnapshotParser.parse(view(press.put("hint", JSONObject().put("effort", "rpe")))).steps.single()
        assertFalse(rpe.showsRir)
    }

    @Test fun heartRateStatsIgnoreImplausibleReadings() {
        val stats = HeartRateStats().add(0.0).add(100.0).add(120.0).add(300.0).add(Double.NaN).add(131.0)
        assertEquals(3, stats.samples)
        assertEquals(117.0, stats.average)
        assertEquals(131.0, stats.maxRounded)
        assertEquals(131.0, stats.latest)
        assertNull(HeartRateStats().average)
    }

    @Test fun walkSessionPausesSurvivesRebootAndEndsWithChanges() {
        var walk = WalkSession("s", "walk", "Walk", plan, startedElapsed = 1_000, startedWall = 50_000, boot = 3)
        assertEquals(60_000, walk.activeMs(61_000, 0, 3))
        walk = walk.pause(61_000)
        assertTrue(walk.paused)
        assertEquals(60_000, walk.activeMs(121_000, 0, 3))
        walk = walk.resume(121_000)
        assertEquals(60_000, walk.pausedMs)
        assertEquals(70_000, walk.activeMs(131_000, 0, 3))
        // After a reboot the uptime anchor is gone: wall clock minus pauses.
        assertEquals(90_000, walk.activeMs(5, 200_000, 4))
        walk = walk.copy(heartRate = HeartRateStats().add(110.0).add(121.0)).end(131_400, 0, 3)
        assertTrue(walk.ended)
        assertFalse(walk.paused)
        assertEquals(70_400, walk.activeMs(999_999, 0, 3))
        val changes = walk.changes()
        assertEquals(70.0, changes.getDouble("durationSeconds"), 0.0)
        assertEquals(116.0, changes.getDouble("avgHeartRate"), 0.0) // 115.5 rounds half up
        assertEquals(121.0, changes.getDouble("maxHeartRate"), 0.0)
        assertEquals(walk, WalkSession.fromJson(walk.toJson()))
        val noHr = WalkSession("s", "walk", "Walk", plan, 0, 0, 1, sensor = "denied").end(10_000, 0, 1).changes()
        assertTrue(noHr.isNull("avgHeartRate"))
        // A walk never logs more than its plan.
        assertEquals(2_400_000L, WalkSession("s", "w", "W", plan, 0, 0, 1).end(9_000_000, 0, 1).endedActiveMs)
    }
}
