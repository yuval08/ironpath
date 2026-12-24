package com.ironpath.wearlink;

import android.content.Context;
import android.util.Log;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.CapabilityClient;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/** All entry points run on a worker. Failed sends leave the durable outbox intact. */
public final class WorkClient {
    public static final String PHONE_V2 = "ironpath_phone_v2";
    public static final String WATCH_V2 = "ironpath_watch_v2";
    static final long HELLO_STALE_MS = 60_000;
    /** Hello runs on caller threads (the phone's plugin thread among them): its capability query is short. */
    static final long HELLO_TIMEOUT_SECONDS = 3;
    /** A diagnostics request younger than this is still in flight; another one would only duplicate chunks. */
    static final long DIAG_IN_FLIGHT_MS = 10_000;
    /** sync.outbox summarizes resend throttling at most once per this window. */
    static final long OUTBOX_LOG_MS = 60_000;
    /** Diagnostic chunks must stay below the 96 KiB work packet limit, envelope included. */
    static final int DIAG_CHUNK_BYTES = 90 * 1024;

    public static boolean isWatch(Context context) {
        return context.getPackageManager().hasSystemFeature("android.hardware.type.watch");
    }
    /** Reachable peers of the other role (v1 or v2 capability), by node id. {@code timeoutSeconds} bounds both queries together. */
    static Map<String, Node> peers(Context context, long timeoutSeconds) throws Exception {
        boolean watch = isWatch(context);
        Map<String, Node> nodes = new LinkedHashMap<>();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(timeoutSeconds);
        for (String capability : watch ? new String[]{LinkProtocol.PHONE, PHONE_V2} : new String[]{LinkProtocol.WATCH, WATCH_V2})
            for (Node node : Tasks.await(Wearable.getCapabilityClient(context).getCapability(capability, CapabilityClient.FILTER_REACHABLE),
                Math.max(1, TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())), TimeUnit.MILLISECONDS).getNodes()) nodes.put(node.getId(), node);
        return nodes;
    }
    public static void publish(Context context, JSONObject input) throws Exception {
        WorkProtocol packet = WorkProtocol.decode(input.toString().getBytes(StandardCharsets.UTF_8));
        Map<String, Node> nodes = peers(context, 10);
        if (nodes.size() != 1) throw new IllegalStateException("Connect exactly one Ironpath watch before sending a workout.");
        try (WorkStore store = new WorkStore(context)) { store.publish(nodes.keySet().iterator().next(), packet); }
        flush(context);
    }
    /** Sends one packet on its own path without storing it (ACKs, hello, diagnostics). */
    public static void send(Context context, String peer, WorkProtocol packet) throws Exception {
        byte[] bytes = packet.encode();
        Wearable.getMessageClient(context).sendMessage(peer, packet.path(), bytes)
            .addOnFailureListener(error -> Log.d("IronpathWork", "Reply failed; the peer retries"));
        tracePacket(context, "out", peer, packet, bytes.length);
    }
    /**
     * debug.packet: one small summary per packet sent or received, while debug logging is on. Diagnostics
     * transfers themselves are skipped, so retrieving the log never grows it.
     */
    static void tracePacket(Context context, String direction, String peer, WorkProtocol packet, int bytes) {
        if (packet.type.startsWith("diag") && !packet.type.equals("diagConfig")) return;
        if (!Diagnostics.isDebug(context)) return;
        try {
            JSONObject data = new JSONObject().put("dir", direction).put("type", packet.type).put("v", packet.version)
                .put("id", Diagnostics.shortId(packet.id)).put("bytes", bytes).put("peer", Diagnostics.shortId(peer));
            if (packet.type.equals("ack")) data.put("of", packet.body.optString("type")).put("state", packet.body.optString("state"));
            Diagnostics.debug(context, "debug.packet", data);
        } catch (Exception ignored) { /* diagnostics only */ }
    }
    /**
     * Phone: tells the watch whether to keep debug diagnostics (Settings → Debug logging). Not durable: it is
     * sent again on every watch hello. A watch older than 0.6.0 fails to decode it and drops it. Without
     * {@code peerOrNull} it uses the stored watch, else the one reachable watch (a short, blocking capability
     * query: call it off the plugin thread). Returns false when no watch is known yet.
     */
    public static boolean sendDiagConfig(Context context, String peerOrNull) {
        try {
            String peer = peerOrNull;
            if (peer == null) try (WorkStore store = new WorkStore(context)) { peer = store.state("phonePeer"); }
            if (peer == null) {
                Map<String, Node> nodes = peers(context, HELLO_TIMEOUT_SECONDS);
                peer = nodes.size() == 1 ? nodes.keySet().iterator().next() : null;
            }
            if (peer == null) return false;
            send(context, peer, new WorkProtocol(2, java.util.UUID.randomUUID().toString(), "diagConfig",
                new JSONObject().put("debug", Diagnostics.isDebug(context))));
            return true;
        } catch (Exception error) {
            Log.d("IronpathWork", "Debug setting not sent; the next hello carries it", error);
            return false;
        }
    }
    /**
     * Watch: streams one live heart-rate sample (heartRateSchema) to the phone of the saved workout. Not durable: a
     * lost sample is replaced by the next. Only sent when that phone's hello lists protocol 3, since older phones
     * cannot decode the packet. Returns false when nothing was sent. Never throws.
     */
    public static boolean sendHeartRate(Context context, JSONObject sample) {
        try {
            String peer;
            JSONObject hello;
            try (WorkStore store = new WorkStore(context)) { peer = store.state("watchPeer"); hello = store.peerHello(peer); }
            if (peer == null || hello == null || !WorkStore.extHello(hello.getJSONObject("hello"))) return false;
            send(context, peer, new WorkProtocol(2, java.util.UUID.randomUUID().toString(), "heartRate", sample));
            return true;
        } catch (Exception error) {
            Log.d("IronpathWork", "Heart rate sample not sent", error);
            return false;
        }
    }
    /** Watch: applies a phone diagConfig. */
    static void applyDiagConfig(Context context, WorkProtocol packet) {
        Diagnostics.setDebug(context, packet.body.optBoolean("debug", Diagnostics.DEFAULT_DEBUG), "phone");
    }
    /** Sends the outbox rows that are due (new rows at once, unacknowledged ones with backoff; see WorkStore.dueOutgoing). */
    public static void flush(Context context) throws Exception {
        JSONObject due;
        try (WorkStore store = new WorkStore(context)) { due = store.dueOutgoing(); }
        JSONArray outgoing = due.getJSONArray("rows");
        JSONArray types = new JSONArray();
        for (int i = 0; i < outgoing.length(); i++) {
            JSONObject row = outgoing.getJSONObject(i);
            WorkProtocol packet = WorkProtocol.decode(row.getJSONObject("packet"));
            // Dispatch without blocking for every peer. Receipt/final ACKs, not send success, clear work.
            Wearable.getMessageClient(context).sendMessage(row.getString("peer"), packet.path(), packet.encode())
                .addOnFailureListener(error -> Log.d("IronpathWork", "Queued packet awaits reconnect"));
            if (types.length() < 8) types.put(packet.type + ":" + Diagnostics.shortId(packet.id));
        }
        noteFlush(context, outgoing.length(), due.getInt("retries"), due.getInt("throttled"));
        if (outgoing.length() > 0 && Diagnostics.isDebug(context))
            Diagnostics.debug(context, "debug.flush", new JSONObject().put("sent", outgoing.length())
                .put("retries", due.getInt("retries")).put("throttled", due.getInt("throttled")).put("packets", types));
    }
    private static final Object OUTBOX_STATS = new Object();
    private static long statsSince, statsSent, statsRetries, statsThrottled;
    /** One sync.outbox event per minute at most, and only while rows are being held back by the backoff. */
    private static void noteFlush(Context context, int sent, int retries, int throttled) {
        JSONObject data = null;
        synchronized (OUTBOX_STATS) {
            long now = android.os.SystemClock.elapsedRealtime();
            if (statsSince == 0 || now < statsSince) statsSince = now;
            statsSent += sent; statsRetries += retries; statsThrottled += throttled;
            if (now - statsSince >= OUTBOX_LOG_MS) {
                try {
                    if (statsThrottled > 0) data = new JSONObject().put("sent", statsSent).put("retries", statsRetries)
                        .put("throttled", statsThrottled).put("windowMs", now - statsSince);
                } catch (Exception ignored) { /* diagnostics only */ }
                statsSince = now; statsSent = 0; statsRetries = 0; statsThrottled = 0;
            }
        }
        if (data != null) {
            try { Diagnostics.record(context, "sync.outbox", new JSONObject().put("data", data)); }
            catch (Exception ignored) { /* diagnostics only */ }
        }
    }
    /** Sends this device's hello to the reachable peer(s). */
    public static void hello(Context context) throws Exception {
        Map<String, Node> nodes = peers(context, HELLO_TIMEOUT_SECONDS);
        try (WorkStore store = new WorkStore(context)) {
            store.putState("peerReachable", Boolean.toString(!nodes.isEmpty()));
            store.putState("helloSentAt", Long.toString(System.currentTimeMillis()));
        }
        for (String node : nodes.keySet()) hello(context, node, false);
    }
    static void hello(Context context, String peer, boolean reply) throws Exception {
        WorkProtocol hello;
        try (WorkStore store = new WorkStore(context)) {
            hello = store.hello(isWatch(context), WatchView.versionName(context), WatchView.versionCode(context), reply);
        }
        send(context, peer, hello);
    }
    /**
     * Hello again if the last one is older than a minute (phone flushWorkout, watch app launch). The attempt
     * is recorded before the capability query, so a failing or slow query is retried once a minute too, not
     * on every call.
     */
    public static void helloIfStale(Context context) {
        try {
            boolean due;
            try (WorkStore store = new WorkStore(context)) { due = claimHello(store, System.currentTimeMillis()); }
            if (due) hello(context);
        } catch (Exception error) { Log.d("IronpathWork", "Hello deferred", error); }
    }
    /** Atomically: is a hello due (sent and attempted more than a minute ago)? If so, records the attempt. */
    static boolean claimHello(WorkStore store, long nowWall) throws Exception {
        return store.write(db -> {
            if (!stale(store.value(db, "helloSentAt"), nowWall, HELLO_STALE_MS) || !stale(store.value(db, "helloAttemptAt"), nowWall, HELLO_STALE_MS)) return false;
            WorkStore.set(db, "helloAttemptAt", Long.toString(nowWall));
            return true;
        });
    }
    private static boolean stale(String at, long nowWall, long maxAgeMs) {
        if (at == null) return true;
        long then = Long.parseLong(at);
        return nowWall - then > maxAgeMs || nowWall < then;
    }
    /**
     * Phone: ask the watch for diagnostics after our cursor. Returns {requested, reason}. Only one request
     * chain runs at a time: while a request is in flight (younger than 10 s) another call reports
     * requested:true without sending, since the running chain will deliver the same events.
     */
    public static JSONObject requestDiagnostics(Context context) throws Exception {
        String peer;
        JSONObject hello;
        try (WorkStore store = new WorkStore(context)) {
            peer = store.state("phonePeer");
            if (peer == null) {
                Map<String, Node> nodes = peers(context, 5);
                peer = nodes.size() == 1 ? nodes.keySet().iterator().next() : null;
            }
            hello = store.peerHello(peer);
        }
        if (peer == null) return new JSONObject().put("requested", false).put("reason", "noWatch");
        if (hello == null || !hello.getJSONObject("hello").getJSONArray("features").toString().contains("\"diag1\""))
            return new JSONObject().put("requested", false).put("reason", "legacyWatch");
        Long after;
        try (WorkStore store = new WorkStore(context)) { after = claimDiagnostics(store, System.currentTimeMillis()); }
        if (after == null) return new JSONObject().put("requested", true).put("reason", "");
        send(context, peer, new WorkProtocol(2, java.util.UUID.randomUUID().toString(), "diagRequest",
            new JSONObject().put("afterSeq", after).put("max", 150)));
        Diagnostics.record(context, "diag.request", new JSONObject().put("data", new JSONObject().put("afterSeq", after)));
        return new JSONObject().put("requested", true).put("reason", "");
    }
    /** Atomically starts a request chain step: the cursor to request after, or null while one is in flight. */
    static Long claimDiagnostics(WorkStore store, long nowWall) throws Exception {
        return store.write(db -> {
            String inFlight = store.value(db, "diagInFlight");
            if (inFlight != null && !stale(new JSONObject(inFlight).getString("at"), nowWall, DIAG_IN_FLIGHT_MS)) return null;
            String cursor = store.value(db, "diagWatchCursor");
            long after = cursor == null ? 0 : Long.parseLong(cursor);
            WorkStore.set(db, "diagInFlight", new JSONObject().put("afterSeq", after).put("at", Long.toString(nowWall)).toString());
            return after;
        });
    }
    /**
     * Phone: settles one diagChunk against the cursor. Returns {advanced, more}: a chunk that does not move the
     * cursor (a duplicate answer to an overlapping request) is ignored; a final empty one ends the chain.
     */
    static JSONObject settleDiagnostics(WorkStore store, JSONObject chunk) throws Exception {
        return store.write(db -> {
            String cursor = store.value(db, "diagWatchCursor");
            long previous = cursor == null ? 0 : Long.parseLong(cursor), last = chunk.getLong("lastSeq");
            boolean advanced = last > previous, more = chunk.getBoolean("more");
            if (advanced) WorkStore.set(db, "diagWatchCursor", Long.toString(last));
            if (advanced || (!more && chunk.getJSONArray("events").length() == 0)) store.delete(db, "diagInFlight");
            return new JSONObject().put("advanced", advanced).put("more", advanced && more);
        });
    }
    /** Watch: answer a diagRequest with chunks (≤150 events, ≤90 KiB each). Not durable. */
    static void sendDiagnostics(Context context, String peer, JSONObject request) throws Exception {
        JSONObject chunk = Diagnostics.chunk(context, request.getLong("afterSeq"), request.getInt("max"), DIAG_CHUNK_BYTES);
        send(context, peer, new WorkProtocol(2, java.util.UUID.randomUUID().toString(), "diagChunk", chunk));
    }
    /** Phone: import a diagChunk and continue while the watch has more and the chunk moved the cursor. */
    static void importDiagnostics(Context context, String peer, JSONObject chunk) throws Exception {
        int added = Diagnostics.importEvents(context, chunk.getJSONArray("events"));
        JSONObject settled;
        try (WorkStore store = new WorkStore(context)) { settled = settleDiagnostics(store, chunk); }
        if (!settled.getBoolean("advanced")) return; // duplicate or empty round: nothing to log, nothing to continue
        Diagnostics.record(context, "diag.import", new JSONObject().put("data", new JSONObject()
            .put("afterSeq", chunk.getLong("lastSeq")).put("received", added).put("more", chunk.getBoolean("more"))));
        if (settled.getBoolean("more")) requestDiagnostics(context);
    }
    /** Compat is cached so the 2 s phone poll never waits on a capability query. */
    static final long COMPAT_TTL_MS = 60_000;
    private static final java.util.concurrent.ExecutorService COMPAT_REFRESH = java.util.concurrent.Executors.newSingleThreadExecutor();
    private static final java.util.concurrent.atomic.AtomicBoolean COMPAT_IN_FLIGHT = new java.util.concurrent.atomic.AtomicBoolean();

    /**
     * Phone compatibility (§6.4 WatchCompat), measured now: exactly one reachable watch whose hello lists
     * protocol 2 with mutations2 and rest2. Blocking (capability queries); refreshes the cache.
     */
    public static JSONObject compat(Context context) throws Exception {
        Map<String, String> nodes = new LinkedHashMap<>();
        java.util.Set<String> v2 = new java.util.HashSet<>();
        try {
            for (Node node : reachable(context, LinkProtocol.WATCH)) nodes.put(node.getId(), node.getDisplayName());
            for (Node node : reachable(context, WATCH_V2)) { nodes.put(node.getId(), node.getDisplayName()); v2.add(node.getId()); }
        } catch (Exception error) { Log.d("IronpathWork", "Capability query failed; treating the watch as unreachable"); nodes.clear(); }
        try (WorkStore store = new WorkStore(context)) { return refreshCompat(store, nodes, v2, System.currentTimeMillis()); }
    }
    /** The cached compat for polling; never touches the network. A stale cache triggers a background refresh. */
    public static JSONObject cachedCompat(Context context) throws Exception {
        JSONObject cached;
        try (WorkStore store = new WorkStore(context)) { cached = cachedCompat(store, System.currentTimeMillis()); }
        if (cached.getBoolean("stale")) refreshCompatAsync(context);
        return cached.getJSONObject("compat");
    }
    static void refreshCompatAsync(Context context) {
        if (!COMPAT_IN_FLIGHT.compareAndSet(false, true)) return;
        Context app = context.getApplicationContext();
        COMPAT_REFRESH.execute(() -> {
            try { compat(app); } catch (Exception error) { Log.d("IronpathWork", "Compat refresh failed", error); }
            finally { COMPAT_IN_FLIGHT.set(false); }
        });
    }
    /** {compat, stale}. Without a cache, a provisional value is built from stored state only. */
    static JSONObject cachedCompat(WorkStore store, long nowWall) throws Exception {
        String text = store.state("compat");
        if (text != null) {
            JSONObject row = new JSONObject(text);
            return new JSONObject().put("compat", row.getJSONObject("value")).put("stale", nowWall - row.getLong("at") > COMPAT_TTL_MS || nowWall < row.getLong("at"));
        }
        String peer = store.state("phonePeer");
        boolean reachable = peer != null && !"false".equals(store.state("peerReachable"));
        Map<String, String> nodes = new LinkedHashMap<>();
        if (reachable) nodes.put(peer, "");
        return new JSONObject().put("compat", compatFrom(store, nodes, nodes.keySet())).put("stale", true);
    }
    static JSONObject refreshCompat(WorkStore store, Map<String, String> nodes, java.util.Set<String> v2Nodes, long nowWall) throws Exception {
        JSONObject value = compatFrom(store, nodes, v2Nodes);
        store.putState("peerReachable", Boolean.toString(!nodes.isEmpty()));
        store.putState("compat", new JSONObject().put("value", value).put("at", nowWall).toString());
        return value;
    }
    /** Pure compat decision from reachable nodes (id → name), the v2-capable subset and stored hellos. */
    static JSONObject compatFrom(WorkStore store, Map<String, String> nodes, java.util.Set<String> v2Nodes) throws Exception {
        String id = nodes.size() == 1 ? nodes.keySet().iterator().next() : store.state("phonePeer");
        JSONObject helloRow = store.peerHello(id), hello = helloRow == null ? null : helloRow.getJSONObject("hello");
        JSONObject peer = id == null ? null : new JSONObject().put("nodeId", id)
            .put("name", nodes.containsKey(id) ? nodes.get(id) : "").put("reachable", nodes.containsKey(id))
            .put("protocols", hello == null ? JSONObject.NULL : hello.getJSONArray("protocols"))
            .put("versionName", hello == null ? JSONObject.NULL : hello.getString("versionName"))
            .put("versionCode", hello == null ? JSONObject.NULL : hello.getLong("versionCode"))
            .put("helloAt", helloRow == null ? JSONObject.NULL : helloRow.getLong("receivedAtWall"));
        String reason;
        if (nodes.isEmpty()) reason = "noWatch";
        else if (nodes.size() > 1) reason = "multipleWatches";
        else if (WorkStore.sharedHello(hello)) reason = "ok";
        else if (hello != null) reason = "watchUpdateRequired";
        else reason = v2Nodes.contains(id) ? "helloPending" : "watchUpdateRequired";
        return new JSONObject().put("phoneProtocols", new JSONArray().put(1).put(2).put(WorkStore.PROTOCOL_EXT).put(WorkStore.PROTOCOL_WALK).put(WorkStore.PROTOCOL_PLAN))
            .put("peer", peer == null ? JSONObject.NULL : peer).put("sharedMode", reason.equals("ok")).put("reason", reason);
    }
    private static java.util.Set<Node> reachable(Context context, String capability) throws Exception {
        return Tasks.await(Wearable.getCapabilityClient(context).getCapability(capability, CapabilityClient.FILTER_REACHABLE), 3, TimeUnit.SECONDS).getNodes();
    }
}
