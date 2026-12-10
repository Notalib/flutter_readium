package dk.nota.flutterreadium

import kotlinx.serialization.Serializable
import org.json.JSONObject
import org.readium.adapter.exoplayer.audio.ExoPlayerPreferences
import org.readium.r2.navigator.preferences.Configurable

private const val DEFAULT_CONTROL_PANEL_TIMEBASE_STRING = "chapter"

/**
 * Audio preferences for Flutter Readium with extra properties.
 */
@Serializable
data class FlutterAudioPreferences(
    val pitch: Double? = null,
    val speed: Double? = null,
    val seekInterval: Double = 30.0,
    val allowExternalSeeking: Boolean = true,
    /** Seconds between position updates. Read when the navigator is created. */
    val updateIntervalSecs: Double? = null,
    val controlPanelInfoType: ControlPanelInfoType? = ControlPanelInfoType.STANDARD,
    val controlPanelTimebase: ControlPanelTimebase? = ControlPanelTimebase.CHAPTER,
) : Configurable.Preferences<FlutterAudioPreferences> {
    override fun plus(other: FlutterAudioPreferences): FlutterAudioPreferences =
        FlutterAudioPreferences(
            pitch = other.pitch ?: pitch,
            speed = other.speed ?: speed,
            seekInterval = other.seekInterval,
            allowExternalSeeking = other.allowExternalSeeking,
            updateIntervalSecs = other.updateIntervalSecs ?: updateIntervalSecs,
            controlPanelInfoType = other.controlPanelInfoType,
            controlPanelTimebase = other.controlPanelTimebase,
        )

    /**
     * Converts FlutterAudioPreferences to ExoPlayerPreferences.
     */
    fun toExoPlayerPreferences(): ExoPlayerPreferences =
        ExoPlayerPreferences(
            pitch = this.pitch,
            speed = this.speed,
        )

    companion object {
        /**
         * Creates FlutterAudioPreferences from a JSON string.
         */
        fun fromJSON(json: String): FlutterAudioPreferences = fromJSON(JSONObject(json))

        /**
         * Creates FlutterAudioPreferences from a JSON object.
         */
        fun fromJSON(jsonObject: JSONObject): FlutterAudioPreferences =
            FlutterAudioPreferences(
                pitch = jsonObject.getDouble("pitch"),
                speed = jsonObject.getDouble("speed"),
                seekInterval = jsonObject.getDouble("seekInterval"),
                allowExternalSeeking = jsonObject.getBoolean("allowExternalSeeking"),
                updateIntervalSecs = jsonObject.optDouble("updateIntervalSecs").takeUnless { it.isNaN() },
                controlPanelInfoType = ControlPanelInfoType.fromString(jsonObject.getString("controlPanelInfoType")),
                controlPanelTimebase =
                    ControlPanelTimebase.fromString(
                        jsonObject.optString("controlPanelTimebase", DEFAULT_CONTROL_PANEL_TIMEBASE_STRING),
                    ),
            )

        /**
         * Converts FlutterAudioPreferences to a JSON object.
         */
        fun toJSON(preferences: FlutterAudioPreferences): JSONObject {
            val jsonObject = JSONObject()
            jsonObject.put("pitch", preferences.pitch)
            jsonObject.put("speed", preferences.speed)
            jsonObject.put("seekInterval", preferences.seekInterval)
            jsonObject.put("allowExternalSeeking", preferences.allowExternalSeeking)
            jsonObject.put("updateIntervalSecs", preferences.updateIntervalSecs)
            jsonObject.put("controlPanelInfoType", preferences.controlPanelInfoType?.toString())
            jsonObject.put("controlPanelTimebase", preferences.controlPanelTimebase?.let(ControlPanelTimebase::toString))
            return jsonObject
        }

        /**
         * Creates FlutterAudioPreferences from a Map.
         */
        fun fromMap(prefs: Map<*, *>): FlutterAudioPreferences =
            FlutterAudioPreferences(
                pitch = prefs["pitch"] as? Double ?: 1.0,
                speed = prefs["speed"] as? Double ?: 1.0,
                seekInterval = prefs["seekInterval"] as? Double ?: 30.0,
                allowExternalSeeking = prefs["allowExternalSeeking"] as? Boolean ?: true,
                updateIntervalSecs = (prefs["updateIntervalSecs"] as? Number)?.toDouble(),
                // TODO: Not sure if this is correct
                controlPanelInfoType = ControlPanelInfoType.fromString(prefs["controlPanelInfoType"] as? String ?: "standard"),
                controlPanelTimebase =
                    ControlPanelTimebase.fromString(prefs["controlPanelTimebase"] as? String ?: DEFAULT_CONTROL_PANEL_TIMEBASE_STRING),
            )
    }
}
