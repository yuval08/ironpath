package com.ironpath.watch.state

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HoldTimerTest {
    private val plank = step("p", style = "timePerSide", load = "bodyweight").copy(timed = TimedPlan(30, 45))

    @Test fun runsReadyLeftSwitchRightAndLogsTheTopOfTheRange() {
        val start = HoldTimer.start(plank, 0)
        assertEquals(HoldTimer.Phase.Ready, start.advance(4_999).phase)
        val left = start.advance(5_000)
        assertEquals(HoldTimer.Phase.Hold, left.phase)
        assertEquals("Left", left.side)
        assertEquals(45_000L, left.remainingMs(5_000))
        val switching = left.advance(50_000)
        assertEquals(HoldTimer.Phase.Switch, switching.phase)
        assertEquals("Right", switching.side)
        assertEquals(HoldTimer.Phase.Hold, switching.advance(55_000).phase)
        // One very late tick still lands on the same result.
        val done = start.advance(900_000)
        assertEquals(HoldTimer.Phase.Done, done.phase)
        assertEquals(mapOf(Field.DurationLeft to 45.0, Field.DurationRight to 45.0), done.values())
    }

    @Test fun stopRecordsTheRealSecondsPerSide() {
        val left = HoldTimer.start(plank, 0).advance(5_000)
        val right = left.tap(5_000 + 32_400).tap(40_000) // stop, then skip the switch countdown
        assertEquals(listOf(32), right.held)
        assertEquals(HoldTimer.Phase.Hold, right.phase)
        assertEquals(mapOf(Field.DurationLeft to 32.0, Field.DurationRight to 28.0), right.tap(68_000).values())
    }

    @Test fun cuesTheStartTheBottomOfTheRangeAndTheEndOnceEach() {
        var timer = HoldTimer.start(plank.copy(entryStyle = "time"), 0)
        val cues = mutableListOf<Pair<Long, HoldTimer.Cue>>()
        var seen = 0L
        for (now in 0L..60_000L step 250) {
            val next = timer.advance(now)
            timer.cue(seen, next, now)?.let { cues += now to it }
            timer = next; seen = now
        }
        assertEquals(listOf(5_000L to HoldTimer.Cue.Start, 35_000L to HoldTimer.Cue.Low, 50_000L to HoldTimer.Cue.End), cues)
        assertEquals(mapOf(Field.Duration to 45.0), timer.values())
    }

    @Test fun countsUpWithoutATarget() {
        val hang = HoldTimer.start(step("h", style = "time").copy(timed = TimedPlan(null, null)), 0).advance(600_000)
        assertEquals(HoldTimer.Phase.Hold, hang.phase)
        assertNull(hang.remainingMs(600_000))
        assertFalse(hang.pastLow(600_000))
        assertNull(hang.nextChange(600_000))
        assertEquals(mapOf(Field.Duration to 61.0), hang.tap(66_000).values())
    }

    @Test fun aRunningHoldOwnsTheScreen() {
        val hold = HoldTimer.start(plank, 0)
        assertTrue(plank.hold)
        assertEquals(listOf(Field.Duration, Field.Weight), step("c", style = "time", load = "dumbbell").fields)
        assertFalse(WatchUiState(hold = hold).showRest)
    }
}
