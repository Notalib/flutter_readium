@file:OptIn(ExperimentalReadiumApi::class)

package dk.nota.flutterreadium

import dk.nota.flutterreadium.models.TextSearchResult
import dk.nota.flutterreadium.navigators.AudioRecoveryPolicy
import dk.nota.flutterreadium.navigators.ExternalTtsBridge
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.InternalReadiumApi
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.publication.Publication
import org.readium.r2.shared.util.Try
import org.readium.r2.shared.util.Url
import org.readium.r2.shared.util.getOrElse
import java.io.FileOutputStream
import java.io.IOException

private const val TAG = "PublicationChannel"

/** Window size used when streaming a resource to a cache file in `getResourceUrl`. */
private const val RESOURCE_CACHE_CHUNK_SIZE = 1L * 1024 * 1024

internal val publicationChannelName = "dk.nota.flutter_readium/main"

@ExperimentalCoroutinesApi
internal class PublicationMethodCallHandler : MethodChannel.MethodCallHandler {
    @OptIn(InternalReadiumApi::class, ExperimentalReadiumApi::class)
    override fun onMethodCall(
        call: MethodCall,
        result: MethodChannel.Result,
    ) {
        CoroutineScope(Dispatchers.IO).launch {
            PluginLog.d(TAG, "::onMethodCall method:${call.method} args:${call.arguments}")

            try {
                val res =
                    handleMethodCallsQueue(
                        call.method,
                        call.arguments,
                    ).getOrElse { error ->
                        result.publicationError(call.method, error)
                        return@launch
                    }

                if (res is Unit) {
                    result.success(null)
                    return@launch
                }

                result.success(res)
            } catch (_: NotImplementedError) {
                result.notImplemented()
            } catch (e: Exception) {
                PluginLog.e(TAG, "Exception: $e")
                PluginLog.e(TAG, "${e.stackTrace}")

                // handleMethodCallsQueue's `arguments as ...` casts throw ClassCastException /
                // NullPointerException for a malformed/missing argument from Dart rather than
                // returning Try.failure - classify those as caller misuse. Anything else is a
                // genuinely unclassified failure; "unknown" is itself a vocabulary member,
                // unlike the e.javaClass.toString() ad hoc code this replaces.
                val error =
                    when (e) {
                        // Already classified deep in a suspend fun that only had `throw`
                        // available (no Try) - use that classification rather than
                        // re-deriving a generic "unknown" from just the message string.
                        is PublicationErrorException -> {
                            e.publicationError
                        }

                        is ClassCastException, is NullPointerException -> {
                            PublicationError.InvalidArgument(e.message ?: "Invalid argument for ${call.method}")
                        }

                        else -> {
                            PublicationError.Unknown(e.message ?: e.toString())
                        }
                    }
                result.publicationError(call.method, error)
            }
        }
    }

    /**
     * This function can be used to handle method calls sequentially if needed.
     */
    private suspend fun handleMethodCallsQueue(
        method: String,
        arguments: Any?,
    ): Try<Any?, PublicationError> {
        when (method) {
            "setLogLevel" -> {
                val levelIndex = arguments as? Int ?: return Try.success(null)
                val level = PluginLogLevel.entries.getOrNull(levelIndex) ?: return Try.success(null)
                PluginLog.w(TAG, "::setLogLevel = $level")
                PluginLog.level = level
                return Try.success(null)
            }

            "setCustomHeaders" -> {
                @Suppress("UNCHECKED_CAST")
                val args = arguments as? Map<String, Map<String, String>> ?: emptyMap()
                val httpHeaders = args["httpHeaders"] ?: emptyMap()

                ReadiumReader.setDefaultHttpHeaders(httpHeaders)
                return Try.success(null)
            }

            "setAudioRecoveryPolicy" -> {
                val args = arguments as? Map<*, *>
                ReadiumReader.audioRecoveryPolicy = AudioRecoveryPolicy.fromMap(args)
                return Try.success(null)
            }

            // Playback on Android does not cut off the microphone, so there is nothing to configure.
            "setAudioSessionConfig" -> {
                return Try.success(null)
            }

            "setCssInjections" -> {
                @Suppress("UNCHECKED_CAST")
                val items = arguments as? List<Map<String, Any?>> ?: emptyList()
                ReadiumReader.cssInjections =
                    items.map { map ->
                        InjectionAsset(
                            assetPath = map["assetPath"] as String,
                            packageName = map["package"] as? String,
                        )
                    }
                return Try.success(null)
            }

            "setJavaScriptInjections" -> {
                @Suppress("UNCHECKED_CAST")
                val items = arguments as? List<Map<String, Any?>> ?: emptyList()
                ReadiumReader.javaScriptInjections =
                    items.map { map ->
                        InjectionAsset(
                            assetPath = map["assetPath"] as String,
                            packageName = map["package"] as? String,
                        )
                    }
                return Try.success(null)
            }

            "loadPublication" -> {
                val args = arguments as List<Any?>
                val pubUrlStr = args[0] as String
                return loadPublication(pubUrlStr)
            }

            "openPublication" -> {
                val args = arguments as List<Any?>
                val pubUrlStr = args[0] as String

                return openPublication(pubUrlStr)
            }

            "closePublication" -> {
                ReadiumReader.closePublication()
                return Try.success(null)
            }

            "ttsEnable" -> {
                val args = arguments as Map<*, *>?
                val ttsPrefs =
                    FlutterTtsPreferences.fromMap(args, ReadiumReader.ttsGetAvailableVoices())
                return ttsEnable(ttsPrefs)
            }

            "ttsSetExternalEngine" -> {
                ExternalTtsBridge.enabled = arguments as? Boolean ?: false
                return Try.success(null)
            }

            "ttsSetPreferences" -> {
                val args = arguments as Map<*, *>?
                val ttsPrefs =
                    FlutterTtsPreferences.fromMap(args, ReadiumReader.ttsGetAvailableVoices())
                return ttsSetPreferences(ttsPrefs)
            }

            "setDecorationStyle" -> {
                val args = arguments as List<*>
                val uttDecoMap = args[0] as Map<*, *>?
                val rangeDecoMap = args[1] as Map<*, *>?
                val decorationPreferences =
                    FlutterDecorationPreferences.fromMap(uttDecoMap, rangeDecoMap)

                return setDecorationStyle(decorationPreferences)
            }

            "ttsGetAvailableVoices" -> {
                return Try.success(ttsGetAvailableVoices())
            }

            "ttsSetVoice" -> {
                val args = arguments as List<*>
                val voiceId = args[0] as String?
                val language = args[1] as String?

                ReadiumReader.ttsSetPreferredVoice(voiceId, language)

                return Try.success(null)
            }

            "play" -> {
                val args = arguments as List<*>
                val fromLocator =
                    (args[0] as? Map<*, *>)?.let {
                        Locator.fromJSON(JSONObject(it))
                    }

                ReadiumReader.play(fromLocator)

                return Try.success(null)
            }

            "pause" -> {
                ReadiumReader.pause()

                return Try.success(null)
            }

            "resume" -> {
                ReadiumReader.resume()

                return Try.success(null)
            }

            "stop" -> {
                ReadiumReader.stop()

                return Try.success(null)
            }

            "next" -> {
                ReadiumReader.next()

                return Try.success(null)
            }

            "previous" -> {
                ReadiumReader.previous()

                return Try.success(null)
            }

            "goToLocator" -> {
                val args = arguments as List<*>
                val locator =
                    (args[0] as? Map<*, *>)?.let {
                        Locator.fromJSON(JSONObject(it))
                    }

                if (locator == null) {
                    return Try.failure(
                        PublicationError.InvalidArgument(
                            "goToLocator: failed to go to locator. Missing locator: ${args[0]} ",
                        ),
                    )
                }

                return Try.success(ReadiumReader.goToLocator(locator))
            }

            "audioEnable" -> {
                val args = arguments as List<*>
                // 0 is AudioPreferences
                val prefs = args[0] as Map<*, *>?

                val preferences =
                    prefs?.let { FlutterAudioPreferences.fromMap(it) }
                        ?: FlutterAudioPreferences()

                val locator =
                    (args[1] as? Map<*, *>)?.let {
                        Locator.fromJSON(JSONObject(it))
                    }

                return audioEnable(locator, preferences)
            }

            "audioSetVolume" -> {
                val volume =
                    (arguments as? Map<*, *>)?.get("volume") as? Double
                        ?: return Try.failure(
                            PublicationError.InvalidArgument("Invalid parameters to audioSetVolume: $arguments"),
                        )

                ReadiumReader.audioSetVolume(volume)

                return Try.success(null)
            }

            "audioSetPreferences" -> {
                val prefs = arguments as Map<*, *>?
                val preferences =
                    prefs?.let { FlutterAudioPreferences.fromMap(it) }
                        ?: FlutterAudioPreferences()

                ReadiumReader.audioUpdatePreferences(preferences)

                return Try.success(null)
            }

            "audioSeekBy" -> {
                val seekOffsetSeconds = arguments as Int
                ReadiumReader.audioSeek(seekOffsetSeconds.toDouble())
                return Try.success(null)
            }

            "searchInPublication" -> {
                ReadiumReader.currentPublication ?: return Try.failure(
                    PublicationError.NoPublicationOpened(),
                )
                val query = arguments as String
                val searchResult =
                    ReadiumReader.searchInPublication(query).getOrElse {
                        return Try.failure(
                            PublicationError.Search(
                                message = it.message ?: "Search failed",
                            ),
                        )
                    }

                val textSearchResults =
                    searchResult.flatMap { col ->
                        col.locators.map {
                            TextSearchResult(
                                locator = it,
                                chapterTitle = it.title,
                                pageNumbers = null,
                            )
                        }
                    }
                return Try.success(textSearchResults.map { it.toJSON().toString() })
            }

            "goToProgression" -> {
                val duration = (arguments as? Double)?.takeIf { it in 0.0..1.0 }

                if (duration != null) {
                    ReadiumReader.goToProgression(duration)
                    return Try.success(true)
                } else {
                    return Try.failure(PublicationError.InvalidArgument("Missing or invalid duration argument: $arguments"))
                }
            }

            "setNarrationSyncEnabled" -> {
                val enabled = arguments as? Boolean ?: return Try.success(null)
                ReadiumReader.setNarrationSyncEnabled(enabled)
                return Try.success(null)
            }

            "getResourceUrl" -> {
                @Suppress("UNCHECKED_CAST")
                val args = arguments as? Map<String, Any?>
                val href =
                    args?.get("href") as? String
                        ?: return Try.failure(
                            PublicationError.InvalidArgument("::getResourceUrl requires a 'href' string argument"),
                        )
                val publication =
                    ReadiumReader.currentPublication
                        ?: return Try.failure(
                            PublicationError.NoPublicationOpened("::getResourceUrl No publication open"),
                        )

                val cacheFile = ResourceFileCache.fileFor(href)
                if (cacheFile.exists()) {
                    PluginLog.d(TAG, "::getResourceUrl. href=$href reused cache file")
                    return Try.success(cacheFile.toURI().toString())
                }

                val url =
                    Url(href)
                        ?: return Try.failure(
                            PublicationError.InvalidArgument("::getResourceUrl Invalid href: $href"),
                        )
                val resource =
                    publication.get(url)
                        ?: return Try.failure(
                            PublicationError.ResourceRead(
                                "::getResourceUrl No resource for href: $href",
                                reason = PublicationError.ReadiumErrorReason.NOT_FOUND,
                            ),
                        )

                try {
                    FileOutputStream(cacheFile).use { out ->
                        var offset = 0L
                        while (true) {
                            val chunk =
                                resource.read(offset until offset + RESOURCE_CACHE_CHUNK_SIZE).getOrElse { readError ->
                                    PluginLog.w(TAG, "::getResourceUrl. Read failed for href: $href. ${readError.message}")
                                    return Try.failure(
                                        PublicationError.ResourceRead(
                                            "::getResourceUrl Read failed for href: $href. ${readError.message}",
                                        ),
                                    )
                                }
                            if (chunk.isEmpty()) break
                            out.write(chunk)
                            offset += chunk.size
                            if (chunk.size < RESOURCE_CACHE_CHUNK_SIZE) break
                        }
                    }
                } catch (e: IOException) {
                    cacheFile.delete()
                    PluginLog.w(TAG, "::getResourceUrl. Failed writing cache file for href: $href. ${e.message}")
                    return Try.failure(
                        PublicationError.ResourceRead(
                            "::getResourceUrl Failed writing cache file for href: $href",
                            reason = PublicationError.ReadiumErrorReason.CACHE,
                        ),
                    )
                }
                PluginLog.d(TAG, "::getResourceUrl. href=$href cached to ${cacheFile.path}")
                return Try.success(cacheFile.toURI().toString())
            }

            else -> {
                throw NotImplementedError()
            }
        }
    }

    /**
     * Load and return the publication manifest from a URL without opening it.
     */
    private suspend fun loadPublication(pubUrlStr: String): Try<String, PublicationError> {
        // Read the open publication as is, as iOS does: it must not be closed below.
        ReadiumReader.currentPublicationFor(pubUrlStr)?.let { return Try.success(it.toDartManifestJson()) }

        val publication =
            ReadiumReader.loadPublicationFromUrl(pubUrlStr).getOrElse { error ->
                return Try.failure(error)
            }

        val pubJsonManifest = publication.toDartManifestJson()

        // Close the publication to avoid leaks.
        publication.close()
        return Try.success(pubJsonManifest)
    }

    /**
     * Open a publication from a URL. If another publication is already opened, it will be closed first.
     *
     * There can be only one... opened publication at a time.
     */
    private suspend fun openPublication(pubUrlStr: String): Try<String, PublicationError> {
        val publication =
            ReadiumReader.openPublicationFromUrl(pubUrlStr).getOrElse { error ->
                return Try.failure(error)
            }

        val pubJsonManifest = publication.toDartManifestJson()

        return Try.success(pubJsonManifest)
    }

    /**
     * Serialises the publication manifest to the JSON string sent to Dart.
     *
     * For image publications (CBZ/DiViNa) whose title kotlin-toolkit's `ImageParser` left blank,
     * this enriches the metadata from `ComicInfo.xml` (see [readComicInfoMetadata]) so Android
     * matches iOS. No-op for any publication that already carries a title.
     */
    private suspend fun Publication.toDartManifestJson(): String {
        val manifestJson = manifest.toJSON()
        if (conformsTo(Publication.Profile.DIVINA) && metadata.title.isNullOrBlank()) {
            readComicInfoMetadata()?.let { info ->
                manifestJson.optJSONObject("metadata")?.apply {
                    if (!info.title.isNullOrBlank()) {
                        put("title", info.title)
                    }
                    if (info.authors.isNotEmpty() && opt("author") == null) {
                        put("author", JSONArray(info.authors))
                    }
                }
            }
        }
        return manifestJson.toString().replace("\\/", "/")
    }

    /**
     * Enable TTS reading with the provided preferences.
     */
    private suspend fun ttsEnable(prefs: FlutterTtsPreferences): Try<Any?, PublicationError> {
        // This only makes sense if a publication is open.
        ReadiumReader.currentPublication ?: return Try.failure(
            PublicationError.NoPublicationOpened(),
        )

        try {
            ReadiumReader.ttsEnable(prefs)
        } catch (e: Exception) {
            // Generic TTS-navigator-creation failure (kotlin-toolkit's TtsNavigatorFactory
            // rejecting the publication, engine init, etc.) - not caller misuse, so
            // TTSError rather than InvalidArgument.
            return Try.failure(PublicationError.TTSFailure(e.message ?: "Failed to enable TTS"))
        }
        return Try.success(null)
    }

    /**
     * Update the TTS preferences. The TTS must be enabled first.
     */
    private suspend fun ttsSetPreferences(ttsPrefs: FlutterTtsPreferences): Try<Any?, PublicationError> {
        // This only makes sense if a publication is open.
        ReadiumReader.currentPublication ?: return Try.failure(
            PublicationError.NoPublicationOpened(),
        )

        try {
            ReadiumReader.ttsSetPreferences(ttsPrefs)
        } catch (e: Exception) {
            return Try.failure(PublicationError.TTSFailure(e.message ?: "Failed to update TTS preferences"))
        }
        return Try.success(null)
    }

    suspend fun setDecorationStyle(decorationPreferences: FlutterDecorationPreferences): Try<Any?, PublicationError> {
        try {
            ReadiumReader.setDecorationStyle(decorationPreferences)
            return Try.success(null)
        } catch (_: Error) {
            return Try.failure(PublicationError.Unknown("Failed to set decoration style"))
        }
    }

    /**
     * Get the list of available TTS voices on the device.
     */
    suspend fun ttsGetAvailableVoices(): List<String> {
        if (ReadiumReader.isExternalTtsActive) return emptyList()

        // If no voices are available, return an empty list.
        val androidVoices = ReadiumReader.ttsGetAvailableVoices()

        val ttsPrefs = ReadiumReader.ttsGetPreferences()
        val voices = ttsPrefs?.voices?.values?.toSet() ?: setOf()

        val voicesJson =
            androidVoices.map {
                JSONObject()
                    .apply {
                        put("identifier", it.id.value)
                        put(
                            "name",
                            it.id.value,
                        ) // ID should be mapped to a readable name on Flutter side.
                        put("quality", it.quality.name.lowercase())
                        put("networkRequired", it.requiresNetwork)
                        put("language", it.language.code)
                        put("active", voices.contains(it.id.value))
                    }.toString()
            }

        return voicesJson
    }

    /**
     * Enable audio (audiobook) reading with optional locator to start from and audio preferences.
     */
    private suspend fun audioEnable(
        locator: Locator?,
        preferences: FlutterAudioPreferences,
    ): Try<Any?, PublicationError> {
        // This only makes sense if a publication is open.
        ReadiumReader.currentPublication ?: return Try.failure(
            PublicationError.NoPublicationOpened(),
        )

        ReadiumReader.audioEnable(locator, preferences)
        return Try.success(null)
    }
}

/**
 * Send a PublicationError back to Flutter via MethodChannel.Result
 */
fun MethodChannel.Result.publicationError(
    method: String,
    error: PublicationError,
) {
    PluginLog.e(
        TAG,
        "$method: PublicationError<${error.errorCode}>: ${error.message}, cause=${error.cause}",
    )

    this.error(
        error.errorCode.wireValue,
        error.message,
        error.toMethodChannelDetails(),
    )
}
