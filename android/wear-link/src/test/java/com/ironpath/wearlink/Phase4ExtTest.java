package com.ironpath.wearlink;

import static org.junit.Assert.*;
import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/** Protocol 3 (Phase 4): step extensions, extension fields, drop rest gating, heart rate, v2 downgrade. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30, manifest = Config.NONE)
public class Phase4ExtTest {
    private static final Clock NOW = new Clock(100_000, 1_000_000, 7);
    private Context context;
    private WorkStore watch, phone;

    @Before public void setUp() throws Exception {
        context = RuntimeEnvironment.getApplication();
        context.deleteDatabase("watch-p4.db"); context.deleteDatabase("phone-p4.db");
        watch = new WorkStore(context, "watch-p4.db"); phone = new WorkStore(context, "phone-p4.db");
        watch.fixedClock = NOW; phone.fixedClock = NOW;
    }
    @After public void close() { watch.close(); phone.close(); }

    static WorkProtocol hello(String role, boolean ext) throws Exception {
        WorkProtocol base = V2.hello(role, V2.uuid(), true);
        JSONArray protocols = new JSONArray().put(1).put(2);
        if (ext) protocols.put(3);
        return new WorkProtocol(2, V2.uuid(), "hello", new JSONObject(base.body.toString()).put("protocols", protocols));
    }
    static JSONObject dropStep(String setId) throws Exception {
        JSONObject step = V2.step(setId, "p1", 3, 3, 3, 0).put("restAfter", 120);
        step.getJSONObject("actual").put("dropWeight", JSONObject.NULL).put("dropReps", JSONObject.NULL)
            .put("dropRir", JSONObject.NULL).put("dropCompleted", false);
        return step.put("drop", new JSONObject().put("drops", 1).put("reductionPercent", 25).put("repsLow", 8)
            .put("repsHigh", 12).put("targetRir", 1).put("weight", 45));
    }
    static JSONObject rampStep(String setId) throws Exception {
        return V2.step(setId, "p1", 1, 0, 3, 0).put("isWarmUp", true).put("restAfter", 60)
            .put("ramp", new JSONObject().put("reps", 12).put("percent", 40).put("note", JSONObject.NULL).put("weight", 25));
    }
    static JSONObject plankStep(String setId) throws Exception {
        JSONObject step = V2.step(setId, "p2", 1, 1, 1, 1).put("entryStyle", "timePerSide").put("target", "30-45 s per side")
            .put("timed", new JSONObject().put("low", 30).put("high", 45));
        step.getJSONObject("actual").put("durationLeft", JSONObject.NULL).put("durationRight", JSONObject.NULL);
        return step;
    }
    static JSONObject walkStep(String setId) throws Exception {
        JSONObject segment = new JSONObject().put("seconds", 180).put("label", "Fast").put("rpeLow", 7).put("rpeHigh", 8);
        JSONObject step = V2.step(setId, "p3", 1, 1, 1, 2).put("entryStyle", "intervals").put("restAfter", 0)
            .put("intervals", new JSONObject().put("warmUpSeconds", 300).put("cycles", 5).put("work", segment)
                .put("recover", new JSONObject(segment.toString()).put("label", "Recovery").put("rpeLow", 3).put("rpeHigh", 4))
                .put("coolDownSeconds", 300));
        step.getJSONObject("actual").put("durationSeconds", JSONObject.NULL).put("avgHeartRate", JSONObject.NULL).put("maxHeartRate", JSONObject.NULL);
        return step;
    }
    static JSONArray extSteps() throws Exception {
        return new JSONArray().put(rampStep("ramp-1")).put(V2.step("set-1", "p1", 2, 1, 3, 0)).put(V2.step("set-2", "p1", 3, 2, 3, 0))
            .put(dropStep("set-3")).put(plankStep("plank-1")).put(walkStep("walk-1"));
    }
    /** Pairs both stores (hellos with or without protocol 3) and delivers {@code steps} to the watch. */
    private void pair(boolean ext, JSONArray steps) throws Exception {
        phone.receive("watch", hello("watch", ext), false);
        watch.receive("phone", hello("phone", ext), true);
        WorkProtocol snapshot = V2.snapshot(V2.snapshotBody("session1", 1, 1, steps));
        phone.publish("watch", snapshot);
        WorkProtocol published = WorkProtocol.decode(new JSONObject(phone.state("published")));
        WorkProtocol ack = watch.receive("phone", published, true);
        phone.receive("watch", ack, false);
    }
    private JSONObject view() throws Exception { return watch.inspect(NOW); }
    private JSONObject step(String setId) throws Exception {
        JSONArray steps = view().getJSONObject("workout").getJSONArray("steps");
        for (int i = 0; i < steps.length(); i++) if (steps.getJSONObject(i).getString("setId").equals(setId)) return steps.getJSONObject(i);
        throw new AssertionError(setId);
    }
    private static String code(Exception error) { return error instanceof SyncError ? ((SyncError) error).code : error.getClass().getSimpleName(); }

    @Test public void helloListsProtocolThreeAndKeepsTheFeatureSet() throws Exception {
        JSONObject body = watch.hello(true, "0.7.0", 8, false).body;
        assertEquals("[1,2,3,4,5]", body.getJSONArray("protocols").toString());
        assertEquals("[\"mutations2\",\"rest2\",\"diag1\",\"resolve1\"]", body.getJSONArray("features").toString());
        assertTrue(WorkStore.extHello(hello("phone", true).body));
        assertFalse(WorkStore.extHello(hello("phone", false).body));
        assertTrue(WorkStore.sharedHello(hello("phone", true).body));
    }

    @Test public void validatesStepExtensionsAndExtensionFields() throws Exception {
        V2.snapshot(V2.snapshotBody("s", 1, 1, extSteps())); // accepted
        JSONObject lightSet = rampStep("l");
        lightSet.getJSONObject("ramp").put("reps", JSONObject.NULL).put("percent", JSONObject.NULL);
        V2.snapshot(V2.snapshotBody("s", 1, 1, new JSONArray().put(lightSet))); // no rep count: accepted
        JSONObject zeroReps = rampStep("z0");
        zeroReps.getJSONObject("ramp").put("reps", 0);
        assertRefused(V2.snapshotBody("s", 1, 1, new JSONArray().put(zeroReps)));
        JSONObject badRamp = rampStep("r");
        badRamp.getJSONObject("ramp").put("percent", 0);
        assertRefused(V2.snapshotBody("s", 1, 1, new JSONArray().put(badRamp)));
        JSONObject unknownKey = V2.step("x", "p", 1, 1, 1, 0).put("dropSet", new JSONObject());
        assertRefused(V2.snapshotBody("s", 1, 1, new JSONArray().put(unknownKey)));
        JSONObject badHr = walkStep("w");
        badHr.getJSONObject("actual").put("maxHeartRate", 301);
        assertRefused(V2.snapshotBody("s", 1, 1, new JSONArray().put(badHr)));
        JSONObject unknownField = V2.step("y", "p", 1, 1, 1, 0);
        unknownField.getJSONObject("actual").put("distance", 3);
        assertRefused(V2.snapshotBody("s", 1, 1, new JSONArray().put(unknownField)));
        // v1 snapshots and commands still refuse extension fields.
        JSONObject v1Step = V2.step("z", "p", 1, 1, 1, 0);
        v1Step.getJSONObject("actual").put("durationLeft", 3);
        try {
            new WorkProtocol(V2.uuid(), "command", new JSONObject().put("protocolVersion", 1).put("epoch", V2.EPOCH)
                .put("sessionId", "s").put("deviceId", V2.uuid()).put("sequence", 1).put("baseRevision", 0).put("action", "set")
                .put("prescriptionId", "p").put("setId", "z").put("exerciseId", "e").put("expected", V2.state())
                .put("changes", new JSONObject().put("durationLeft", 3)));
            fail("v1 command accepted an extension field");
        } catch (IllegalArgumentException expected) { /* refused */ }
    }
    private static void assertRefused(JSONObject body) {
        try { V2.snapshot(body); fail("accepted"); } catch (Exception expected) { /* refused */ }
    }

    @Test public void validatesHeartRatePackets() throws Exception {
        JSONObject sample = new JSONObject().put("sessionId", "s").put("setId", "w").put("bpm", 120).put("avg", 110.5)
            .put("max", 140).put("samples", 10).put("measuredAtWall", 5).put("sensor", "ok");
        WorkProtocol packet = new WorkProtocol(2, V2.uuid(), "heartRate", sample);
        assertEquals(WorkProtocol.PATH_V2, packet.path());
        for (JSONObject bad : new JSONObject[]{new JSONObject(sample.toString()).put("bpm", 400),
            new JSONObject(sample.toString()).put("sensor", "maybe"), new JSONObject(sample.toString()).put("x", 1)}) {
            try { new WorkProtocol(2, V2.uuid(), "heartRate", bad); fail("accepted " + bad); } catch (Exception expected) { /* refused */ }
        }
    }

    @Test public void phoneStoresStreamedHeartRateWithoutAcknowledging() throws Exception {
        pair(true, extSteps());
        JSONObject sample = new JSONObject().put("sessionId", "session1").put("setId", "walk-1").put("bpm", 121).put("avg", 111)
            .put("max", 133).put("samples", 4).put("measuredAtWall", 5).put("sensor", "ok");
        assertNull(phone.receive("watch", new WorkProtocol(2, V2.uuid(), "heartRate", sample), false));
        JSONObject stored = phone.inspect(NOW).getJSONObject("heartRate");
        assertEquals(121, stored.getJSONObject("sample").getInt("bpm"));
        assertEquals(NOW.wall, stored.getLong("receivedAtWall"));
        // A watch the phone has no handoff with is ignored.
        assertNull(phone.receive("stranger", new WorkProtocol(2, V2.uuid(), "heartRate", new JSONObject(sample.toString()).put("bpm", 90)), false));
        assertEquals(121, phone.inspect(NOW).getJSONObject("heartRate").getJSONObject("sample").getInt("bpm"));
    }

    @Test public void phoneLogsEveryStreamedBpmForTheSession() throws Exception {
        pair(true, extSteps());
        JSONObject base = new JSONObject().put("sessionId", "session1").put("setId", "walk-1").put("avg", 111)
            .put("max", 133).put("samples", 4).put("sensor", "ok");
        phone.receive("watch", new WorkProtocol(2, V2.uuid(), "heartRate", new JSONObject(base.toString()).put("bpm", 100).put("measuredAtWall", 1000)), false);
        phone.receive("watch", new WorkProtocol(2, V2.uuid(), "heartRate", new JSONObject(base.toString()).put("bpm", 110).put("measuredAtWall", 6000)), false);
        // Repeated reading and a null bpm (no signal) are not logged.
        phone.receive("watch", new WorkProtocol(2, V2.uuid(), "heartRate", new JSONObject(base.toString()).put("bpm", 110).put("measuredAtWall", 6000)), false);
        phone.receive("watch", new WorkProtocol(2, V2.uuid(), "heartRate", new JSONObject(base.toString()).put("bpm", JSONObject.NULL).put("measuredAtWall", 9000)), false);
        JSONObject log = phone.inspect(NOW).getJSONObject("heartRateLog");
        assertEquals("session1", log.getString("sessionId"));
        JSONArray samples = log.getJSONArray("samples");
        assertEquals(2, samples.length());
        assertEquals(6000, samples.getJSONObject(1).getLong("t"));
        assertEquals(110, samples.getJSONObject(1).getInt("bpm"));
        assertEquals("walk-1", samples.getJSONObject(1).getString("setId"));
        // A new session starts a fresh log.
        phone.receive("watch", new WorkProtocol(2, V2.uuid(), "heartRate", new JSONObject(base.toString()).put("sessionId", "session2").put("bpm", 90).put("measuredAtWall", 7000)), false);
        assertEquals(1, phone.inspect(NOW).getJSONObject("heartRateLog").getJSONArray("samples").length());
    }

    @Test public void publishDowngradesExtensionsForAProtocolTwoWatch() throws Exception {
        pair(false, extSteps());
        JSONObject published = new JSONObject(phone.state("published")).getJSONObject("body");
        JSONArray steps = published.getJSONArray("steps");
        for (int i = 0; i < steps.length(); i++) {
            JSONObject step = steps.getJSONObject(i);
            for (String key : WorkStore.STEP_EXTENSIONS) assertFalse(key, step.has(key));
            assertEquals(7, step.getJSONObject("actual").length());
        }
        assertFalse(step("plank-1").getBoolean("supported"));
        assertFalse(step("walk-1").getBoolean("supported"));
        assertTrue(step("set-1").getBoolean("supported"));
        assertEquals("ramp rest kept", 60, step("ramp-1").getInt("restAfter"));
        assertFalse(view().getJSONObject("peer").getBoolean("ext"));
    }

    @Test public void aLaterProtocolThreeHelloRepublishesTheStrippedSnapshotInFull() throws Exception {
        pair(false, extSteps());
        assertFalse(step("walk-1").getBoolean("supported"));
        // The watch is upgraded to 0.7.0 mid-workout: its new hello lists protocol 3.
        phone.receive("watch", hello("watch", true), false);
        watch.receive("phone", hello("phone", true), true);
        WorkProtocol published = WorkProtocol.decode(new JSONObject(phone.state("published")));
        assertTrue(published.body.getJSONArray("steps").getJSONObject(0).has("ramp"));
        phone.receive("watch", watch.receive("phone", published, true), false);
        assertTrue(step("walk-1").getBoolean("supported"));
        assertTrue(step("ramp-1").has("ramp"));
        assertTrue(step("set-3").has("drop"));
        // An unchanged hello resends nothing new.
        String before = phone.state("published");
        phone.receive("watch", hello("watch", true), false);
        assertEquals(before, phone.state("published"));
    }

    @Test public void publishKeepsExtensionsForAProtocolThreeWatch() throws Exception {
        pair(true, extSteps());
        assertTrue(step("set-3").has("drop"));
        assertTrue(step("ramp-1").has("ramp"));
        assertEquals(30, step("plank-1").getJSONObject("timed").getInt("low"));
        assertTrue(view().getJSONObject("peer").getBoolean("ext"));
    }

    @Test public void dropGatesRestUntilItIsLoggedAndUndoCancelsTheRest() throws Exception {
        pair(true, extSteps());
        JSONObject seen = new JSONObject().put("reps", JSONObject.NULL).put("weight", JSONObject.NULL);
        watch.logSet("set-3", seen, new JSONObject().put("reps", 10).put("weight", 60), NOW.elapsed, NOW.wall, NOW.boot);
        assertNull("no rest between the working set and its drop", watch.rest() == null ? null : RestRules.running(watch.rest()) ? "running" : null);
        assertEquals("set-3", view().getString("pendingDrop"));

        WorkProtocol drop = watch.logDrop("set-3", new JSONObject().put("dropWeight", JSONObject.NULL).put("dropReps", JSONObject.NULL),
            new JSONObject().put("dropWeight", 45).put("dropReps", 9), NOW.elapsed, NOW.wall, NOW.boot);
        assertEquals("edit", drop.body.getString("op"));
        assertEquals("{\"dropWeight\":45,\"dropReps\":9,\"dropCompleted\":true}", sorted(drop.body.getJSONObject("changes")));
        assertTrue(RestRules.running(watch.rest()));
        assertEquals(120_000, RestRules.duration(watch.rest()));
        assertEquals(drop.id, watch.rest().getString("sourceOp"));
        assertTrue(view().isNull("pendingDrop"));
        JSONObject actual = step("set-3").getJSONObject("actual");
        assertEquals(60, actual.getInt("weight"));
        assertEquals(45, actual.getInt("dropWeight"));

        watch.undoLast();
        assertFalse(RestRules.running(watch.rest()));
        assertEquals("set-3", view().getString("pendingDrop"));
        try { watch.logDrop("set-1", null, new JSONObject().put("dropReps", 3), NOW.elapsed, NOW.wall, NOW.boot); fail(); }
        catch (SyncError error) { assertEquals("invalid", error.code); }
    }

    @Test public void logsTimedSidesAndWalksOnlyWithExtensionFields() throws Exception {
        pair(true, extSteps());
        WorkProtocol plank = watch.logSet("plank-1", new JSONObject(),
            new JSONObject().put("durationLeft", 35).put("durationRight", 32), NOW.elapsed, NOW.wall, NOW.boot);
        assertEquals(35, plank.body.getJSONObject("changes").getInt("durationLeft"));
        WorkProtocol walk = watch.logSet("walk-1", new JSONObject(), new JSONObject().put("durationSeconds", 2400)
            .put("avgHeartRate", 118).put("maxHeartRate", 146), NOW.elapsed, NOW.wall, NOW.boot);
        assertEquals(146, walk.body.getJSONObject("changes").getInt("maxHeartRate"));
        // A step without the extension field (an older phone) refuses it.
        try {
            watch.logSet("set-1", new JSONObject(), new JSONObject().put("durationLeft", 3), NOW.elapsed, NOW.wall, NOW.boot);
            fail("logged an extension field on a plain step");
        } catch (SyncError error) { assertEquals("legacy", error.code); }
    }

    @Test public void downgradeLeavesPlainSnapshotsUntouched() throws Exception {
        JSONObject plain = V2.snapshotBody("s", 1, 1, V2.steps());
        assertSame(plain, WorkStore.downgradeSnapshot(plain));
    }

    private static String sorted(JSONObject object) throws Exception {
        java.util.List<String> keys = new java.util.ArrayList<>();
        for (var it = object.keys(); it.hasNext();) keys.add(it.next());
        java.util.Collections.sort(keys, (a, b) -> order(a) - order(b));
        StringBuilder out = new StringBuilder("{");
        for (String key : keys) { if (out.length() > 1) out.append(','); out.append('"').append(key).append("\":").append(object.get(key)); }
        return out.append('}').toString();
    }
    private static int order(String key) { return MutationRules.ALL_FIELDS.indexOf(key); }
}
