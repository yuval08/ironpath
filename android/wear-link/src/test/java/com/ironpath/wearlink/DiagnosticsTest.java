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

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30, manifest = Config.NONE)
public class DiagnosticsTest {
    private Context context;
    @Before public void setUp() { context = RuntimeEnvironment.getApplication(); Diagnostics.deviceOverride = "watch"; }
    @After public void tearDown() { Diagnostics.deviceOverride = null; Diagnostics.store(context).close(); }

    @Test public void keepsAtMost500EventsPerDevice() throws Exception {
        Diagnostics.setDebug(context, false);
        for (int i = 0; i < 520; i++) Diagnostics.record(context, "rest.op", new JSONObject().put("data", new JSONObject().put("i", i)));
        assertEquals(500, Diagnostics.summary(context).getJSONObject("watch").getLong("count"));
        assertEquals(519, Diagnostics.recent(context, "watch", 1).getJSONObject(0).getJSONObject("data").getInt("i"));
    }
    @Test public void prunesEventsOlderThan14Days() throws Exception {
        Diagnostics.setDebug(context, false);
        Diagnostics.store(context).insert(event("phone", System.currentTimeMillis() - Diagnostics.MAX_AGE_MS + 60_000));
        Diagnostics.store(context).insert(event("phone", System.currentTimeMillis() - Diagnostics.MAX_AGE_MS - 1000));
        assertEquals(1, Diagnostics.summary(context).getJSONObject("phone").getLong("count"));
    }
    @Test public void importDeduplicatesByDeviceAndId() throws Exception {
        Diagnostics.deviceOverride = "phone";
        JSONObject e = event("watch", System.currentTimeMillis());
        assertEquals(1, Diagnostics.importEvents(context, new JSONArray().put(e)));
        assertEquals(0, Diagnostics.importEvents(context, new JSONArray().put(e)));
        assertEquals(0, Diagnostics.importEvents(context, new JSONArray().put(event("phone", System.currentTimeMillis()))));
        assertEquals(1, Diagnostics.summary(context).getJSONObject("watch").getLong("count"));
        assertFalse(Diagnostics.summary(context).getJSONObject("watch").isNull("lastRetrievedAt"));
    }
    @Test public void recordNeverThrows() throws Exception {
        Diagnostics.record(context, "unknown.type", null);
        Diagnostics.record(context, "rest.op", new JSONObject().put("timerId", "not-a-uuid").put("data", new JSONObject().put("big", "x".repeat(5000))));
        Diagnostics.store(context).getWritableDatabase().close();
        Diagnostics.record(context, "rest.op", null);
        JSONObject latest = Diagnostics.recent(context, "watch", 1).getJSONObject(0);
        assertEquals("rest.op", latest.getString("type"));
        JSONArray all = Diagnostics.recent(context, null, 10);
        assertTrue(all.getJSONObject(all.length() - 1).getJSONObject("data").optBoolean("truncated"));
        assertTrue(all.getJSONObject(all.length() - 1).isNull("timerId"));
    }
    @Test public void chunksStayWithinTheByteBudget() throws Exception {
        for (int i = 0; i < 40; i++) Diagnostics.record(context, "rest.op", new JSONObject().put("data", new JSONObject().put("pad", "x".repeat(1500))));
        JSONObject chunk = Diagnostics.chunk(context, 0, 150, 20 * 1024);
        assertTrue(chunk.getBoolean("more"));
        assertTrue(chunk.toString().length() < 20 * 1024);
        JSONObject rest = Diagnostics.chunk(context, chunk.getLong("lastSeq"), 150, 200 * 1024);
        assertFalse(rest.getBoolean("more"));
        assertEquals(40, chunk.getJSONArray("events").length() + rest.getJSONArray("events").length());
        new WorkProtocol(2, V2.uuid(), "diagChunk", rest); // valid on the wire
    }
    @Test public void permissionSnapshotsAreRecordedOnlyWhenTheyChange() throws Exception {
        JSONObject granted = new JSONObject().put("notifications", true).put("exactAlarms", true);
        assertTrue(Diagnostics.recordIfChanged(context, "perm.snapshot", granted));
        assertFalse(Diagnostics.recordIfChanged(context, "perm.snapshot", new JSONObject(granted.toString())));
        assertTrue(Diagnostics.recordIfChanged(context, "perm.snapshot", new JSONObject().put("notifications", false).put("exactAlarms", true)));
        JSONArray events = Diagnostics.recent(context, "watch", 10);
        assertEquals(2, events.length());
        assertFalse(events.getJSONObject(0).getJSONObject("data").getBoolean("notifications"));
    }
    @Test public void debugLoggingIsOnByDefaultAndPersists() throws Exception {
        assertTrue(Diagnostics.isDebug(context));
        assertTrue(Diagnostics.summary(context).getBoolean("debug"));
        Diagnostics.setDebug(context, false, "settings");
        assertFalse(Diagnostics.isDebug(context));
        Diagnostics.store(context).close();
        assertFalse("read back from the meta table", Diagnostics.isDebug(context));
        JSONObject config = Diagnostics.recent(context, "watch", 1).getJSONObject(0);
        assertEquals("diag.config", config.getString("type"));
        assertEquals("settings", config.getJSONObject("data").getString("source"));
        assertFalse(config.getJSONObject("data").getBoolean("debug"));
        Diagnostics.setDebug(context, false, "phone"); // unchanged: not recorded again
        assertEquals(1, Diagnostics.recent(context, "watch", 10).length());
    }
    @Test public void debugEventsAreRecordedOnlyWhileEnabled() throws Exception {
        Diagnostics.setDebug(context, false);
        Diagnostics.debug(context, "debug.packet", new JSONObject().put("type", "ack"));
        assertEquals(0, Diagnostics.recent(context, "watch", 10).length() - 1); // only diag.config
        Diagnostics.setDebug(context, true);
        Diagnostics.debug(context, "debug.packet", new JSONObject().put("type", "ack"));
        JSONObject latest = Diagnostics.recent(context, "watch", 1).getJSONObject(0);
        assertEquals("debug.packet", latest.getString("type"));
        assertEquals("ack", latest.getJSONObject("data").getString("type"));
        assertEquals(3, Diagnostics.recent(context, "watch", 10).length());
        for (String type : new String[]{"diag.config", "debug.packet", "debug.flush", "debug.alarm", "debug.service", "debug.ambient", "debug.app", "debug.walk"})
            assertTrue(type, Diagnostics.known(type));
    }
    @Test public void debugLoggingKeeps5000EventsFor30Days() throws Exception {
        Diagnostics.setDebug(context, true);
        long now = System.currentTimeMillis();
        Diagnostics.store(context).insert(event("phone", now - 20L * 24 * 60 * 60 * 1000));
        Diagnostics.store(context).insert(event("phone", now - Diagnostics.DEBUG_MAX_AGE_MS - 1000));
        assertEquals("20 days old is kept, 30+ is pruned", 1, Diagnostics.summary(context).getJSONObject("phone").getLong("count"));
        for (int i = 0; i < Diagnostics.DEBUG_MAX_PER_DEVICE + 20; i++)
            Diagnostics.store(context).insert(event("watch", now).put("data", new JSONObject().put("i", i)));
        assertEquals(5000, Diagnostics.summary(context).getJSONObject("watch").getLong("count"));
        assertEquals(5000, Diagnostics.recent(context, "watch", 10_000).length());
        // Turning it off goes back to 500 / 14 days on the next event.
        Diagnostics.setDebug(context, false);
        Diagnostics.store(context).insert(event("watch", now));
        Diagnostics.store(context).insert(event("phone", now));
        assertEquals(500, Diagnostics.summary(context).getJSONObject("watch").getLong("count"));
        assertEquals("the 20-day-old phone event is pruned", 1, Diagnostics.summary(context).getJSONObject("phone").getLong("count"));
    }
    @Test public void diagConfigFromThePhoneSetsTheWatchFlag() throws Exception {
        WorkClient.applyDiagConfig(context, new WorkProtocol(2, V2.uuid(), "diagConfig", new JSONObject().put("debug", false)));
        assertFalse(Diagnostics.isDebug(context));
        assertEquals("phone", Diagnostics.recent(context, "watch", 1).getJSONObject(0).getJSONObject("data").getString("source"));
        WorkClient.applyDiagConfig(context, new WorkProtocol(2, V2.uuid(), "diagConfig", new JSONObject().put("debug", true)));
        assertTrue(Diagnostics.isDebug(context));
    }
    @Test public void aPacketThisBuildCannotDecodeIsDroppedWithoutThrowing() throws Exception {
        byte[] future = new JSONObject().put("version", 2).put("id", V2.uuid()).put("type", "futureType")
            .put("body", new JSONObject()).toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
        assertNull(LinkListenerService.decodeOrNull(future, WorkProtocol.PATH_V2));
        assertNull(LinkListenerService.decodeOrNull("not json".getBytes(java.nio.charset.StandardCharsets.UTF_8), WorkProtocol.PATH_V2));
        assertNull("diagConfig is never valid on the rest path", LinkListenerService.decodeOrNull(
            new WorkProtocol(2, V2.uuid(), "diagConfig", new JSONObject().put("debug", true)).encode(), WorkProtocol.REST_PATH));
        assertNotNull(LinkListenerService.decodeOrNull(
            new WorkProtocol(2, V2.uuid(), "diagConfig", new JSONObject().put("debug", true)).encode(), WorkProtocol.PATH_V2));
        assertEquals("nothing was recorded", 0, Diagnostics.recent(context, null, 10).length());
    }
    private static JSONObject diagChunk(long lastSeq, boolean more, int events) throws Exception {
        JSONArray list = new JSONArray();
        for (int i = 0; i < events; i++) list.put(event("watch", System.currentTimeMillis()));
        return new JSONObject().put("events", list).put("lastSeq", lastSeq).put("more", more);
    }
    @Test public void onlyOneDiagnosticsRequestChainRunsAndDuplicateChunksDoNotContinueIt() throws Exception {
        context.deleteDatabase("diag-chain.db");
        WorkStore store = new WorkStore(context, "diag-chain.db");
        long t = 1_000_000;
        assertEquals(Long.valueOf(0), WorkClient.claimDiagnostics(store, t));
        assertNull("a second hello's request joins the running chain", WorkClient.claimDiagnostics(store, t + 500));
        JSONObject first = WorkClient.settleDiagnostics(store, diagChunk(150, true, 3));
        assertTrue(first.getBoolean("advanced"));
        assertTrue(first.getBoolean("more"));
        assertEquals(Long.valueOf(150), WorkClient.claimDiagnostics(store, t + 600)); // the chain continues from the cursor
        // The overlapping request's identical answer does not move the cursor: ignored, chain not forked.
        JSONObject duplicate = WorkClient.settleDiagnostics(store, diagChunk(150, true, 3));
        assertFalse(duplicate.getBoolean("advanced"));
        assertFalse(duplicate.getBoolean("more"));
        assertNull(WorkClient.claimDiagnostics(store, t + 700));
        // The final empty answer ends the chain; a lost answer expires after 10 s.
        WorkClient.settleDiagnostics(store, diagChunk(150, false, 0));
        assertEquals(Long.valueOf(150), WorkClient.claimDiagnostics(store, t + 800));
        assertNull(WorkClient.claimDiagnostics(store, t + 5_000));
        assertEquals(Long.valueOf(150), WorkClient.claimDiagnostics(store, t + 11_000));
        store.close();
    }
    @Test public void aFailedHelloIsRetriedOncePerMinuteNotOnEveryFlush() throws Exception {
        context.deleteDatabase("hello-claim.db");
        WorkStore store = new WorkStore(context, "hello-claim.db");
        long t = 5_000_000;
        assertTrue(WorkClient.claimHello(store, t));
        // The capability query failed: helloSentAt was never written, yet the next flush does not retry.
        assertFalse(WorkClient.claimHello(store, t + 2_000));
        assertFalse(WorkClient.claimHello(store, t + 59_000));
        assertTrue(WorkClient.claimHello(store, t + 61_000));
        store.putState("helloSentAt", Long.toString(t + 200_000));
        assertFalse(WorkClient.claimHello(store, t + 230_000)); // a recent success also counts
        store.close();
    }
    private static JSONObject event(String device, long at) throws Exception {
        return new JSONObject().put("id", V2.uuid()).put("seq", 1).put("device", device).put("type", "rest.op").put("at", at)
            .put("elapsed", 1).put("boot", 1).put("sessionId", JSONObject.NULL).put("timerId", JSONObject.NULL)
            .put("revision", JSONObject.NULL).put("opId", JSONObject.NULL).put("data", new JSONObject());
    }
}
