package com.ironpath.watch.state

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OngoingPlanTest {
    private fun inspect(phase: String, session: String?) = JSONObject().put("phase", phase).put("mode", "shared")
        .put("syncState", "synced").put("conflicts", JSONArray())
        .apply {
            if (session != null) put("workout", JSONObject().put("epoch", "e").put("sessionId", session).put("title", "Upper")
                .put("revision", 1).put("elapsedSeconds", 0.0).put("elapsedRunning", false).put("elapsedReceivedElapsed", 0)
                .put("steps", JSONArray()))
        }

    private fun snapshot(phase: String, session: String?) = SnapshotParser.parse(inspect(phase, session))

    @Test fun aNewWorkoutPostsIt() {
        assertEquals(OngoingAction.Post, OngoingPlan.decide(null, snapshot("active", "a")))
        assertEquals(OngoingAction.Post, OngoingPlan.decide(null, snapshot("resting", "a")))
    }

    @Test fun aSwitchReplacesIt() {
        assertEquals(OngoingAction.Replace, OngoingPlan.decide("a", snapshot("active", "b")))
    }

    @Test fun theSameWorkoutUpdatesIt() {
        assertEquals(OngoingAction.Update, OngoingPlan.decide("a", snapshot("active", "a")))
        assertEquals(OngoingAction.Update, OngoingPlan.decide("a", snapshot("finishing", "a")))
    }

    @Test fun aPhoneFinishOrNoWorkoutClearsIt() {
        assertEquals(OngoingAction.Clear, OngoingPlan.decide("a", snapshot("closed", "a")))
        assertEquals(OngoingAction.Clear, OngoingPlan.decide("a", snapshot("idle", null)))
        // Also when this process never posted it (a notification left from before a restart).
        assertEquals(OngoingAction.Clear, OngoingPlan.decide(null, snapshot("closed", "a")))
        assertFalse(OngoingPlan.shows(snapshot("closed", "a")))
        assertTrue(OngoingPlan.shows(snapshot("phoneControl", "a")))
    }
}
