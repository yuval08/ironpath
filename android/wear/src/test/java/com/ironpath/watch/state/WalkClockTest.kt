package com.ironpath.watch.state

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Protocol 4 on the watch: the phone's walk clock and lining the local walk up with it. */
class WalkClockTest {
    private val plan = IntervalPlan(300, 5, IntervalPlan.Segment(180, "Fast", 7.0, 8.0),
        IntervalPlan.Segment(180, "Recovery", 3.0, 4.0), 300)
    private val total = plan.totalSeconds * 1000L
    /** Started at uptime 1 000 / wall 50 000; "now" is uptime 61 000 / wall 110 000, so 60 s active. */
    private val walk = WalkSession("s", "walk", "Walk", plan, startedElapsed = 1_000, startedWall = 50_000, boot = 3,
        heartRate = HeartRateStats().add(120.0), announcedPiece = 0)
    private val nowElapsed = 61_000L
    private val nowWall = 110_000L

    @Test fun clockActiveTime() {
        assertEquals(40_000, WalkClock(40_000, null).activeAt(nowWall, total))
        assertEquals(50_000, WalkClock(40_000, 100_000).activeAt(nowWall, total))
        assertEquals(40_000, WalkClock(40_000, 200_000).activeAt(nowWall, total)) // skew never counts backwards
        assertEquals(total, WalkClock(total + 5, 1).activeAt(nowWall, total))
    }

    @Test fun inStepWithinDriftIsUnchanged() {
        assertSame(walk, walk.alignTo(WalkClock(0, 50_000 + 1_000), nowElapsed, nowWall, 3))
        assertSame(walk, walk.alignTo(WalkClock(0, 50_000 - 1_500), nowElapsed, nowWall, 3))
    }

    @Test fun reanchorsToThePhoneClock() {
        // The phone started 10 s later: 50 s active there, 60 s here.
        val aligned = walk.alignTo(WalkClock(0, 60_000), nowElapsed, nowWall, 3)
        assertEquals(50_000, aligned.activeMs(nowElapsed, nowWall, 3))
        assertEquals(55_000, aligned.activeMs(nowElapsed + 5_000, nowWall + 5_000, 3))
        assertFalse(aligned.paused)
        assertEquals(walk.heartRate, aligned.heartRate)
        assertEquals(walk.announcedPiece, aligned.announcedPiece)
    }

    @Test fun followsPauseAndResume() {
        val paused = walk.alignTo(WalkClock(45_000, null), nowElapsed, nowWall, 3)
        assertTrue(paused.paused)
        assertEquals(45_000, paused.activeMs(nowElapsed + 30_000, nowWall + 30_000, 3))
        val resumed = paused.alignTo(WalkClock(45_000, nowWall), nowElapsed + 1_000, nowWall + 1_000, 3)
        assertFalse(resumed.paused)
        assertEquals(46_000, resumed.activeMs(nowElapsed + 1_000, nowWall + 1_000, 3))
        assertEquals(56_000, resumed.activeMs(nowElapsed + 11_000, nowWall + 11_000, 3))
        // Paused on both, same time: nothing to do.
        assertSame(paused, paused.alignTo(WalkClock(45_000, null), nowElapsed + 5_000, nowWall + 5_000, 3))
    }

    @Test fun endedWalkNeverMoves() {
        val ended = walk.end(nowElapsed, nowWall, 3)
        assertSame(ended, ended.alignTo(WalkClock(0, 1), nowElapsed, nowWall, 3))
    }

    private fun workout(session: String, completed: Boolean = false) =
        Workout("e", session, "T", 1, 0.0, false, 0, false, true, listOf(step("walk", completed = completed, style = "intervals")))

    @Test fun aWalkFromAnotherWorkoutIsObsolete() {
        val ended = walk.end(nowElapsed, nowWall, 3)
        assertTrue(ended.obsolete(workout("later")))
        assertTrue(ended.obsolete(null))
        assertTrue(walk.obsolete(workout("later")))
        // Still savable: keep it for the "Save walk" screen.
        assertFalse(ended.obsolete(workout("s")))
        assertFalse(walk.obsolete(workout("s")))
        // Logged on the phone meanwhile: a running walk is stopped by the sync, an ended one is done with.
        assertTrue(ended.obsolete(workout("s", completed = true)))
        assertFalse(walk.obsolete(workout("s", completed = true)))
    }

    @Test fun anEndedWalkNeverHidesTheRestScreen() {
        val resting = SnapshotParser.parse(JSONObject().put("phase", "resting").put("mode", "shared").put("syncState", "synced")
            .put("workout", JSONObject.NULL).put("conflicts", JSONArray()).put("rest", JSONObject().put("timerId", "r").put("id", "r")
                .put("localRev", 1).put("revision", 1).put("state", "running").put("active", true).put("endsElapsed", 90_000)
                .put("remainingMs", 60_000).put("durationMs", 90_000).put("origin", "phone")))
        val state = WatchUiState(snapshot = resting)
        assertTrue(state.showRest)
        assertTrue(state.copy(walk = walk.end(nowElapsed, nowWall, 3)).showRest)
        assertFalse(state.copy(walk = walk).showRest)
    }

    @Test fun parsesTheClock() {
        val segment = JSONObject().put("seconds", 180).put("label", "Fast").put("rpeLow", 7).put("rpeHigh", 8)
        fun step(clock: Any?) = JSONObject().put("setId", "walk").put("prescriptionId", "p").put("exerciseId", "e").put("name", "Walk")
            .put("setNumber", 1).put("workingNumber", 1).put("workingTotal", 1).put("isWarmUp", false).put("entryStyle", "intervals")
            .put("loadType", "none").put("unit", "lb").put("target", "").put("recommendedWeight", JSONObject.NULL)
            .put("band", JSONObject.NULL).put("restAfter", 0).put("supported", true).put("slot", JSONObject.NULL).put("group", 0)
            .put("bandLabel", JSONObject.NULL).put("review", false).put("actual", JSONObject().put("completed", false))
            .put("intervals", JSONObject().put("warmUpSeconds", 300).put("cycles", 5).put("work", segment).put("recover", segment)
                .put("coolDownSeconds", 300).apply { if (clock != null) put("clock", clock) })
        fun parsed(clock: Any?) = SnapshotParser.parse(JSONObject().put("phase", "active").put("mode", "shared").put("syncState", "synced")
            .put("workout", JSONObject().put("epoch", "e").put("sessionId", "s").put("title", "T").put("revision", 1)
                .put("steps", JSONArray().put(step(clock)))).put("conflicts", JSONArray())).step("walk")!!.walkClock
        assertNull(parsed(null))
        assertNull(parsed(JSONObject.NULL))
        assertEquals(WalkClock(5_000, null), parsed(JSONObject().put("activeMs", 5_000).put("runningSinceWall", JSONObject.NULL)))
        assertEquals(WalkClock(0, 1_234), parsed(JSONObject().put("activeMs", 0).put("runningSinceWall", 1_234)))
    }
}
