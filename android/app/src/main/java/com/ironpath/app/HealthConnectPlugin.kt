package com.ironpath.app

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.activity.result.ActivityResult
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.BasalMetabolicRateRecord
import androidx.health.connect.client.records.BodyFatRecord
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.ExerciseSegment
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.HeartRateRecord
import androidx.health.connect.client.records.LeanBodyMassRecord
import androidx.health.connect.client.records.Record
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.records.metadata.Device
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.health.connect.client.units.Length
import androidx.health.connect.client.units.Mass
import androidx.health.connect.client.units.Percentage
import androidx.health.connect.client.units.Power
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.reflect.KClass
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * Health Connect bridge (phase 8). The JS side (src/utils/healthConnect.ts) decides WHAT to
 * write; this class only maps payloads onto Health Connect records. Every record carries a
 * clientRecordId + clientRecordVersion, so writing the same session or entry again updates
 * the existing record instead of adding a duplicate.
 *
 * Nothing here loads a Health Connect class below API 28 (Health Connect's floor); the
 * library itself is declared minSdk 26 and overridden in the manifest.
 */
@CapacitorPlugin(name = "HealthConnect")
class HealthConnectPlugin : Plugin() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun handleOnDestroy() {
        scope.cancel()
        super.handleOnDestroy()
    }

    private fun supported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P

    private fun sdkStatus(): String {
        if (!supported()) return "unsupported"
        return when (HealthConnectClient.getSdkStatus(context, PROVIDER)) {
            HealthConnectClient.SDK_AVAILABLE -> "available"
            HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED -> "updateRequired"
            // Android 14+ ships Health Connect in the system; before that it is an app to install.
            else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) "unsupported" else "notInstalled"
        }
    }

    private fun client(): HealthConnectClient = HealthConnectClient.getOrCreate(context)

    private fun launch(call: PluginCall, work: suspend () -> JSObject) {
        scope.launch {
            try {
                call.resolve(work())
            } catch (error: SecurityException) {
                call.reject(error.message ?: "Health Connect permission missing", "permission")
            } catch (error: IllegalArgumentException) {
                call.reject(error.message ?: "Invalid Health Connect record", "invalid")
            } catch (error: Exception) {
                call.reject(error.message ?: "Health Connect failed", "failed")
            }
        }
    }

    private suspend fun grantedKinds(): Set<String> {
        val granted = client().permissionController.getGrantedPermissions()
        return PERMISSIONS.filterValues { granted.contains(it) }.keys
    }

    private suspend fun statusObject(): JSObject {
        val status = sdkStatus()
        val result = JSObject()
        result.put("status", status)
        result.put("granted", JSArray(if (status == "available") grantedKinds().toList() else emptyList<String>()))
        return result
    }

    @PluginMethod
    fun getStatus(call: PluginCall) = launch(call) { statusObject() }

    /** Health Connect's own permission screen for every Ironpath permission. */
    @PluginMethod
    fun requestAccess(call: PluginCall) {
        if (sdkStatus() != "available") {
            call.reject("Health Connect is not available", "unavailable")
            return
        }
        val intent = PermissionController.createRequestPermissionResultContract()
            .createIntent(context, PERMISSIONS.values.toSet())
        try {
            startActivityForResult(call, intent, "accessResult")
        } catch (error: ActivityNotFoundException) {
            call.reject("Health Connect permission screen not found", "unavailable")
        }
    }

    @ActivityCallback
    private fun accessResult(call: PluginCall?, @Suppress("UNUSED_PARAMETER") result: ActivityResult) {
        if (call == null) return
        // Re-read rather than trusting the contract's result: it omits earlier grants.
        launch(call) { statusObject() }
    }

    /** Play Store page for Health Connect (Android 13 and below, or when an update is required). */
    @PluginMethod
    fun openInstall(call: PluginCall) {
        val uri = Uri.parse("market://details?id=$PROVIDER&url=healthconnect%3A%2F%2Fonboarding")
        val store = Intent(Intent.ACTION_VIEW, uri)
            .setPackage("com.android.vending")
            .putExtra("overlay", true)
            .putExtra("callerId", context.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(store)
        } catch (error: ActivityNotFoundException) {
            val web = Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=$PROVIDER"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try { context.startActivity(web) } catch (ignored: ActivityNotFoundException) {
                call.reject("No app store available", "unavailable")
                return
            }
        }
        call.resolve()
    }

    /** Health Connect's settings, where the user reviews or revokes Ironpath's access. */
    @PluginMethod
    fun openSettings(call: PluginCall) {
        if (!supported()) {
            call.reject("Health Connect is not available", "unavailable")
            return
        }
        try {
            context.startActivity(
                Intent(HealthConnectClient.ACTION_HEALTH_CONNECT_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            call.resolve()
        } catch (error: ActivityNotFoundException) {
            call.reject("Health Connect settings not found", "unavailable")
        }
    }

    /**
     * Writes one workout: the ExerciseSessionRecord plus, when present, its DistanceRecord and
     * HeartRateRecord. Records whose permission is not granted are skipped and reported.
     */
    @PluginMethod
    fun writeSession(call: PluginCall) = launch(call) {
        val session = call.getObject("session") ?: throw IllegalArgumentException("session is required")
        val granted = grantedKinds()
        val version = session.getLong("version")
        val start = instant(session.getString("startTime"))
        val end = instant(session.getString("endTime"))
        require(end.isAfter(start)) { "endTime must be after startTime" }
        val records = mutableListOf<Record>()
        val skipped = mutableListOf<String>()

        if (granted.contains("writeExercise")) {
            val segments = session.optJSONArray("segments").objects().map { segment ->
                ExerciseSegment(
                    startTime = instant(segment.getString("startTime")),
                    endTime = instant(segment.getString("endTime")),
                    segmentType = SEGMENT_TYPES[segment.optString("type")] ?: ExerciseSegment.EXERCISE_SEGMENT_TYPE_UNKNOWN,
                )
            }
            records += ExerciseSessionRecord(
                startTime = start,
                startZoneOffset = offset(start),
                endTime = end,
                endZoneOffset = offset(end),
                metadata = metadata(session.getString("clientRecordId") ?: throw IllegalArgumentException("clientRecordId is required"), version),
                exerciseType = EXERCISE_TYPES[session.optString("exerciseType")]
                    ?: ExerciseSessionRecord.EXERCISE_TYPE_OTHER_WORKOUT,
                title = session.optString("title").ifBlank { null },
                notes = session.optString("notes").ifBlank { null },
                segments = segments,
            )
        } else {
            skipped += "writeExercise"
        }

        session.optJSONObject("distance")?.let { distance ->
            if (!granted.contains("writeDistance")) {
                skipped += "writeDistance"
                return@let
            }
            records += DistanceRecord(
                startTime = start,
                startZoneOffset = offset(start),
                endTime = end,
                endZoneOffset = offset(end),
                distance = Length.meters(distance.getDouble("meters")),
                metadata = metadata(distance.getString("clientRecordId"), version),
            )
        }

        session.optJSONObject("heartRate")?.let { heartRate ->
            val samples = heartRate.optJSONArray("samples").objects().map {
                HeartRateRecord.Sample(instant(it.getString("time")), it.getLong("bpm"))
            }
            if (samples.isEmpty()) return@let
            if (!granted.contains("writeHeartRate")) {
                skipped += "writeHeartRate"
                return@let
            }
            records += HeartRateRecord(
                startTime = start,
                startZoneOffset = offset(start),
                endTime = end,
                endZoneOffset = offset(end),
                samples = samples,
                metadata = metadata(heartRate.getString("clientRecordId"), version),
            )
        }

        if (records.isNotEmpty()) client().insertRecords(records)
        writeResult(records.size, skipped)
    }

    /** Writes one body-composition entry as Weight/BodyFat/LeanBodyMass/BasalMetabolicRate records. */
    @PluginMethod
    fun writeBodyComposition(call: PluginCall) = launch(call) {
        val entry = call.getObject("entry") ?: throw IllegalArgumentException("entry is required")
        val granted = grantedKinds()
        val version = entry.getLong("version")
        val time = instant(entry.getString("time"))
        val zone = offset(time)
        val records = mutableListOf<Record>()
        val skipped = mutableListOf<String>()
        for (item in entry.optJSONArray("records").objects()) {
            val kind = item.getString("kind")
            val permission = BODY_PERMISSIONS[kind] ?: throw IllegalArgumentException("Unknown kind $kind")
            if (!granted.contains(permission)) {
                skipped += permission
                continue
            }
            val meta = metadata(item.getString("clientRecordId"), version)
            val value = item.getDouble("value")
            val record: Record = when (kind) {
                "weight" -> WeightRecord(time = time, zoneOffset = zone, weight = Mass.kilograms(value), metadata = meta)
                "bodyFat" -> BodyFatRecord(time = time, zoneOffset = zone, percentage = Percentage(value), metadata = meta)
                "leanBodyMass" -> LeanBodyMassRecord(time = time, zoneOffset = zone, mass = Mass.kilograms(value), metadata = meta)
                else -> BasalMetabolicRateRecord(
                    time = time,
                    zoneOffset = zone,
                    basalMetabolicRate = Power.kilocaloriesPerDay(value),
                    metadata = meta,
                )
            }
            records += record
        }
        if (records.isNotEmpty()) client().insertRecords(records)
        writeResult(records.size, skipped)
    }

    /** Weight and body-fat readings since `since` (ISO), from every app that wrote them. */
    @PluginMethod
    fun readBodyComposition(call: PluginCall) = launch(call) {
        val since = instant(call.getString("since"))
        val granted = grantedKinds()
        val result = JSObject()
        val weights = JSONArray()
        if (granted.contains("readWeight")) {
            readAll(WeightRecord::class, since).forEach {
                weights.put(reading(it.metadata, it.time, it.zoneOffset).put("kg", it.weight.inKilograms))
            }
        }
        val bodyFat = JSONArray()
        if (granted.contains("readBodyFat")) {
            readAll(BodyFatRecord::class, since).forEach {
                bodyFat.put(reading(it.metadata, it.time, it.zoneOffset).put("percent", it.percentage.value))
            }
        }
        result.put("weights", weights)
        result.put("bodyFat", bodyFat)
        result
    }

    private suspend fun <T : Record> readAll(type: KClass<T>, since: Instant): List<T> {
        val out = mutableListOf<T>()
        var token: String? = null
        do {
            val response = client().readRecords(
                ReadRecordsRequest(
                    recordType = type,
                    timeRangeFilter = TimeRangeFilter.after(since),
                    pageToken = token,
                ),
            )
            out += response.records
            token = response.pageToken
        } while (token != null && out.size < MAX_READ)
        return out
    }

    private fun reading(metadata: Metadata, time: Instant, zone: ZoneOffset?): JSONObject {
        val local = time.atOffset(zone ?: offset(time)).toLocalDate().toString()
        return JSONObject()
            .put("id", metadata.id)
            .put("time", time.toString())
            .put("localDate", local)
            .put("origin", metadata.dataOrigin.packageName)
            .put("clientRecordId", metadata.clientRecordId ?: JSONObject.NULL)
    }

    private fun writeResult(written: Int, skipped: List<String>): JSObject {
        val result = JSObject()
        result.put("written", written)
        result.put("skipped", JSArray(skipped.distinct()))
        return result
    }

    private fun metadata(clientRecordId: String, version: Long): Metadata =
        Metadata.manualEntry(clientRecordId = clientRecordId, clientRecordVersion = version, device = PHONE)

    private fun offset(at: Instant): ZoneOffset = ZoneId.systemDefault().rules.getOffset(at)

    private fun instant(value: String?): Instant {
        require(!value.isNullOrBlank()) { "timestamp is required" }
        return try {
            Instant.parse(value)
        } catch (error: Exception) {
            OffsetDateTime.parse(value).toInstant()
        }
    }

    private fun JSONArray?.objects(): List<JSONObject> =
        if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

    companion object {
        private const val PROVIDER = "com.google.android.apps.healthdata"
        private const val MAX_READ = 5000
        private val PHONE by lazy { Device(type = Device.TYPE_PHONE) }

        /** Short names shared with the JS side, mapped to Health Connect permission strings. */
        private val PERMISSIONS: Map<String, String> by lazy {
            mapOf(
                "writeExercise" to HealthPermission.getWritePermission(ExerciseSessionRecord::class),
                "writeHeartRate" to HealthPermission.getWritePermission(HeartRateRecord::class),
                "writeDistance" to HealthPermission.getWritePermission(DistanceRecord::class),
                "writeWeight" to HealthPermission.getWritePermission(WeightRecord::class),
                "writeBodyFat" to HealthPermission.getWritePermission(BodyFatRecord::class),
                "writeLeanBodyMass" to HealthPermission.getWritePermission(LeanBodyMassRecord::class),
                "writeBasalMetabolicRate" to HealthPermission.getWritePermission(BasalMetabolicRateRecord::class),
                "readWeight" to HealthPermission.getReadPermission(WeightRecord::class),
                "readBodyFat" to HealthPermission.getReadPermission(BodyFatRecord::class),
            )
        }

        private val BODY_PERMISSIONS = mapOf(
            "weight" to "writeWeight",
            "bodyFat" to "writeBodyFat",
            "leanBodyMass" to "writeLeanBodyMass",
            "bmr" to "writeBasalMetabolicRate",
        )

        private val EXERCISE_TYPES = mapOf(
            "strength" to ExerciseSessionRecord.EXERCISE_TYPE_STRENGTH_TRAINING,
            "walking" to ExerciseSessionRecord.EXERCISE_TYPE_WALKING,
        )

        private val SEGMENT_TYPES = mapOf(
            "walking" to ExerciseSegment.EXERCISE_SEGMENT_TYPE_WALKING,
            "rest" to ExerciseSegment.EXERCISE_SEGMENT_TYPE_REST,
        )
    }
}
