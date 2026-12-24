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

/** Protocol 4: the interval walk's clock is shared (walk ops watch → phone, intervals.clock phone → watch). */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30, manifest = Config.NONE)
public class WalkClockTest {
    private static final Clock NOW = new Clock(100_000, 1_000_000, 7);
    private Context context;
    private WorkStore watch, phone;

    @Before public void setUp() throws Exception {
        context = RuntimeEnvironment.getApplication();
        context.deleteDatabase("watch-walk.db"); context.deleteDatabase("phone-walk.db");
        watch = new WorkStore(context, "watch-walk.db"); phone = new WorkStore(context, "phone-walk.db");
        watch.fixedClock = NOW; phone.fixedClock = NOW;
    }
    @After public void close() { watch.close(); phone.close(); }

    static WorkProtocol hello(String role, int... extra) throws Exception {
        WorkProtocol base = V2.hello(role, V2.uuid(), true);
        JSONArray protocols = new JSONArray().put(1).put(2);
        for (int p : extra) protocols.put(p);
        return new WorkProtocol(2, V2.uuid(), "hello", new JSONObject(base.body.toString()).put("protocols", protocols));
    }
    static JSONObject clockedWalk(String setId, Object clock) throws Exception {
        JSONObject step = Phase4ExtTest.walkStep(setId);
        step.getJSONObject("intervals").put("clock", clock);
        return step;
    }
    private void pair(int... protocols) throws Exception {
        phone.receive("watch", hello("watch", protocols), false);
        watch.receive("phone", hello("phone", protocols), true);
        JSONObject clock = new JSONObject().put("activeMs", 60_000).put("runningSinceWall", 999_000);
        phone.publish("watch", V2.snapshot(V2.snapshotBody("session1", 1, 1, new JSONArray().put(clockedWalk("walk-1", clock)))));
        WorkProtocol published = WorkProtocol.decode(new JSONObject(phone.state("published")));
        phone.receive("watch", watch.receive("phone", published, true), false);
    }
    private JSONObject publishedWalk() throws Exception {
        return WorkProtocol.decode(new JSONObject(phone.state("published"))).body.getJSONArray("steps").getJSONObject(0);
    }

    @Test public void helloListsProtocolFour() throws Exception {
        assertEquals("[1,2,3,4,5]", watch.hello(true, "0.7.1", 9, false).body.getJSONArray("protocols").toString());
        assertTrue(WorkStore.walkHello(hello("phone", 3, 4).body));
        assertFalse(WorkStore.walkHello(hello("phone", 3).body));
    }

    @Test public void snapshotClockValidates() throws Exception {
        V2.snapshot(V2.snapshotBody("s", 1, 1, new JSONArray().put(clockedWalk("w", JSONObject.NULL))));
        V2.snapshot(V2.snapshotBody("s", 1, 1, new JSONArray().put(clockedWalk("w",
            new JSONObject().put("activeMs", 0).put("runningSinceWall", JSONObject.NULL)))));
        try {
            V2.snapshot(V2.snapshotBody("s", 1, 1, new JSONArray().put(clockedWalk("w",
                new JSONObject().put("activeMs", -1).put("runningSinceWall", JSONObject.NULL)))));
            fail("negative activeMs accepted");
        } catch (Exception expected) { /* refused */ }
        try {
            V2.snapshot(V2.snapshotBody("s", 1, 1, new JSONArray().put(clockedWalk("w",
                new JSONObject().put("activeMs", 0).put("runningSinceWall", JSONObject.NULL).put("extra", 1)))));
            fail("unknown clock key accepted");
        } catch (Exception expected) { /* refused */ }
    }

    @Test public void protocolThreeWatchGetsNoClock() throws Exception {
        pair(3);
        JSONObject intervals = publishedWalk().getJSONObject("intervals");
        assertFalse(intervals.has("clock"));
        assertEquals(300, intervals.getInt("warmUpSeconds"));
        assertFalse(watch.phoneSharesWalk());
        assertNull(watch.logWalk("walk-1", "start", 1_000_000));
    }

    @Test public void protocolFourWatchGetsTheClock() throws Exception {
        pair(3, 4);
        assertEquals(60_000, publishedWalk().getJSONObject("intervals").getJSONObject("clock").getLong("activeMs"));
        assertTrue(watch.phoneSharesWalk());
    }

    private JSONObject shownWalk() throws Exception { return watch.inspect().getJSONObject("workout").getJSONArray("steps").getJSONObject(0); }

    @Test public void walkTapHoldsThePhoneClockUntilASnapshotCoversIt() throws Exception {
        pair(3, 4);
        assertFalse(shownWalk().optBoolean("walkPending"));
        WorkProtocol tap = watch.logWalk("walk-1", "pause", 999_500);
        assertNotNull(tap);
        assertEquals("walk", tap.body.getString("op"));
        assertEquals("pause", tap.body.getJSONObject("walk").getString("action"));
        assertEquals(0, tap.body.getJSONObject("changes").length());
        // The phone's validation accepts it.
        assertNotNull(WorkProtocol.decode(tap.json()));
        assertTrue(shownWalk().getBoolean("walkPending"));
        // Answered, but the stored snapshot still has the running clock: following it would undo the pause.
        watch.receive("phone", V2.result(tap, "committed", "ok", 2, false, null), true);
        assertEquals(2, watch.inspect().getJSONObject("workout").getLong("revision"));
        assertTrue(shownWalk().getBoolean("walkPending"));
        // The snapshot that contains the pause.
        JSONObject paused = new JSONObject().put("activeMs", 60_500).put("runningSinceWall", JSONObject.NULL);
        JSONObject body = V2.snapshotBody("session1", 2, 1, new JSONArray().put(clockedWalk("walk-1", paused)));
        body.put("epoch", tap.body.getString("epoch")).put("sequences", new JSONObject().put(tap.body.getString("deviceId"), tap.body.getLong("sequence")));
        assertEquals("received", watch.receive("phone", V2.snapshot(body), true).body.getString("state"));
        assertFalse(shownWalk().optBoolean("walkPending"));
        assertEquals(60_500, shownWalk().getJSONObject("intervals").getJSONObject("clock").getLong("activeMs"));
        try { watch.logWalk("walk-1", "stop", 1); fail("unknown action accepted"); }
        catch (SyncError expected) { assertEquals("invalid", expected.code); }
    }

    @Test public void aTapThePhoneIgnoredFollowsThePhoneAgain() throws Exception {
        pair(3, 4);
        WorkProtocol tap = watch.logWalk("walk-1", "start", 999_500);
        watch.receive("phone", V2.result(tap, "committed", "noop", 1, false, null), true);
        assertFalse(shownWalk().optBoolean("walkPending"));
    }

    @Test public void walkShapeRules() throws Exception {
        pair(3, 4);
        JSONObject body = watch.logWalk("walk-1", "start", 999_000).body;
        assertRefused(new JSONObject(body.toString()).put("walk", JSONObject.NULL));
        assertRefused(new JSONObject(body.toString()).put("walk", new JSONObject().put("action", "jump").put("atWall", 1)));
        assertRefused(new JSONObject(body.toString()).put("expected", new JSONObject().put("reps", JSONObject.NULL))
            .put("changes", new JSONObject().put("reps", 5)));
        JSONObject edit = new JSONObject(body.toString()).put("op", "edit")
            .put("expected", new JSONObject().put("reps", JSONObject.NULL)).put("changes", new JSONObject().put("reps", 5));
        assertRefused(edit);
        edit.remove("walk");
        new WorkProtocol(2, edit.getString("opId"), "mutation", edit); // plain edit without walk: accepted
    }
    private static void assertRefused(JSONObject body) throws Exception {
        try { new WorkProtocol(2, body.getString("opId"), "mutation", body); fail("accepted"); }
        catch (IllegalArgumentException expected) { /* refused */ }
    }
}
