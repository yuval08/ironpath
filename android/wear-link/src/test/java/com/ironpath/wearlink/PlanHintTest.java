package com.ironpath.wearlink;

import static org.junit.Assert.*;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** Protocol 5: per-set hints, `time` holds, slow-first walks, and what older watches receive instead. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30, manifest = Config.NONE)
public class PlanHintTest {
    static JSONObject hint(Object weight) throws Exception {
        JSONObject hint = new JSONObject().put("weight", weight).put("reps", 9).put("effort", "rir");
        for (String key : new String[]{"repsLeft", "repsRight", "durationSeconds", "durationLeft", "durationRight"}) hint.put(key, JSONObject.NULL);
        return hint;
    }
    private static JSONObject body() throws Exception {
        JSONObject hold = Phase4ExtTest.plankStep("hold").put("entryStyle", "time");
        JSONObject actual = hold.getJSONObject("actual");
        actual.remove("durationLeft"); actual.remove("durationRight"); actual.put("durationSeconds", JSONObject.NULL);
        JSONObject walk = WalkClockTest.clockedWalk("walk", JSONObject.NULL);
        walk.getJSONObject("intervals").put("slowFirst", true);
        return V2.snapshotBody("s", 1, 1, new JSONArray().put(V2.step("set", "p1", 1, 1, 1, 0).put("hint", hint(72.5))).put(hold).put(walk));
    }
    private static JSONArray sentTo(int... protocols) throws Exception {
        return WorkStore.snapshotFor(V2.snapshot(body()), WalkClockTest.hello("watch", protocols).body).body.getJSONArray("steps");
    }

    @Test public void aProtocolFiveWatchGetsEverything() throws Exception {
        JSONArray steps = sentTo(3, 4, 5);
        assertEquals(72.5, steps.getJSONObject(0).getJSONObject("hint").getDouble("weight"), 0);
        assertTrue(steps.getJSONObject(1).getBoolean("supported"));
        assertTrue(steps.getJSONObject(2).getBoolean("supported"));
        assertTrue(steps.getJSONObject(2).getJSONObject("intervals").getBoolean("slowFirst"));
    }

    @Test public void olderWatchesLogHoldsAndSlowFirstWalksOnThePhone() throws Exception {
        for (int[] protocols : new int[][]{{3, 4}, {3}, {}}) {
            JSONArray steps = sentTo(protocols);
            assertFalse(steps.getJSONObject(0).has("hint"));
            assertTrue(steps.getJSONObject(0).getBoolean("supported"));
            assertFalse(steps.getJSONObject(1).getBoolean("supported"));
            JSONObject walk = steps.getJSONObject(2);
            assertFalse(walk.getBoolean("supported"));
            if (walk.has("intervals")) {
                assertFalse(walk.getJSONObject("intervals").has("slowFirst"));
                assertEquals(protocols.length == 2, walk.getJSONObject("intervals").has("clock"));
            }
        }
    }

    @Test public void refusesMalformedHints() throws Exception {
        for (JSONObject bad : new JSONObject[]{hint(1).put("effort", "x"), hint(-1), hint(1).put("extra", 1)}) {
            JSONObject step = V2.step("set", "p1", 1, 1, 1, 0).put("hint", bad);
            try { V2.snapshot(V2.snapshotBody("s", 1, 1, new JSONArray().put(step))); fail("accepted " + bad); }
            catch (Exception expected) { /* refused */ }
        }
    }

    @Test public void nextUpShowsTheHintWeightBeforeTheRecommendedOne() throws Exception {
        JSONObject snapshot = body();
        JSONObject step = snapshot.getJSONArray("steps").getJSONObject(0).put("recommendedWeight", 60);
        assertEquals(72.5, NextUp.compute(snapshot, null).getDouble("weight"), 0);
        step.put("hint", hint(JSONObject.NULL));
        assertEquals(60, NextUp.compute(snapshot, null).getDouble("weight"), 0);
        step.getJSONObject("actual").put("weight", 80);
        assertEquals(80, NextUp.compute(snapshot, null).getDouble("weight"), 0);
    }
}
