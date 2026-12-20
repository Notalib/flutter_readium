package dk.nota.flutterreadium.navigators

import android.os.Bundle
import dk.nota.flutterreadium.FlutterAudioPreferences
import dk.nota.flutterreadium.OrderedLocatorEmitter
import dk.nota.flutterreadium.PluginLog
import dk.nota.flutterreadium.ReadiumReader
import dk.nota.flutterreadium.XhtmlIdTree
import dk.nota.flutterreadium.cleanHref
import dk.nota.flutterreadium.copyWithTimeFragment
import dk.nota.flutterreadium.findReadingOrderLink
import dk.nota.flutterreadium.getReadingOrderItemDuration
import dk.nota.flutterreadium.getTextId
import dk.nota.flutterreadium.models.FlutterMediaOverlay
import dk.nota.flutterreadium.models.cueStepTarget
import dk.nota.flutterreadium.progression
import dk.nota.flutterreadium.timeWithDuration
import dk.nota.flutterreadium.tocHref
import dk.nota.flutterreadium.withMainContext
import dk.nota.flutterreadium.xhtmlIdTree
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.readium.r2.navigator.Decoration
import org.readium.r2.navigator.extensions.time
import org.readium.r2.shared.DelicateReadiumApi
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.InternalReadiumApi
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.publication.Publication
import org.readium.r2.shared.publication.html.cssSelector
import org.readium.r2.shared.util.Url
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

private const val TAG = "SyncAudiobookNavigator"

private const val SYNC_AUDIO_DECORATION_ID_UTTERANCE = "synced-utterance"

@OptIn(ExperimentalCoroutinesApi::class, ExperimentalReadiumApi::class)
class SyncAudiobookNavigator(
    publication: Publication,
    /**
     * The media overlays for the current publication, if any. These are used to map between the audio narration and the text
     */
    private val mediaOverlays: List<FlutterMediaOverlay?>,
    timebasedListener: TimebasedListener,
    initialLocator: Locator?,
    preferences: FlutterAudioPreferences,
) : AudiobookNavigator(publication, timebasedListener, initialLocator, preferences) {
    init {
        // We need to translate the epub based locator to an audio based locator
        this.initialLocator =
            initialLocator?.let { locator -> mapTextLocatorToMediaOverlayLocator(locator) }
    }

    private var pendingTextInitialLocator = initialLocator

    override suspend fun initNavigator() {
        pendingTextInitialLocator?.let { pending ->
            initialLocator = anchorUncuedTextLocator(pending)?.let { mapTextLocatorToMediaOverlayLocator(it) }
            pendingTextInitialLocator = null
        }
        super.initNavigator()
    }

    val decorationGroup = "sync-audio"

    private val locatorEmitter =
        OrderedLocatorEmitter(
            enrich = { ReadiumReader.epubEnrichLocatorWithTocHref(it) },
            onLocator = { locator, link -> timebaseListener.onTimebasedCurrentLocatorChanges(locator, link) },
        )

    /** Parsed XHTML id trees by resource, null when a resource could not be read. */
    private val xhtmlIdTrees = mutableMapOf<Url, XhtmlIdTree?>()

    override fun setupNavigatorListeners() {
        val navigator = audioNavigator
        if (navigator == null) {
            PluginLog.e(TAG, "::setupNavigatorListeners - navigator is null")
            return
        }

        super.setupNavigatorListeners()

        navigator.currentLocator
            .map { locator ->
                val duration = publication.getReadingOrderItemDuration(locator.href)
                val timeOffset = locator.locations.timeWithDuration(duration) ?: 0.seconds

                mediaOverlays
                    .firstNotNullOfOrNull {
                        it?.findItemInRange(
                            locator.href,
                            timeOffset,
                        )
                    }?.takeIf { it.syncTextLocator != null }
                    ?.let { mediaOverlay ->
                        PluginLog.d(
                            TAG,
                            "::setupNavigatorListeners - syncTextLocator $timeOffset, locator:${mediaOverlay.syncTextLocator}",
                        )
                        Pair(mediaOverlay, mediaOverlay.syncTextLocator!!)
                    }
            }.filterNotNull()
            .onEach { (mediaOverlay, textLocator) ->
                // Skip a cue that is already synced, e.g. by a cue step.
                if (!markCueSynced(textLocator)) return@onEach

                ReadiumReader.epubSyncToLocator(textLocator, false, mediaOverlay.duration)

                decorateCurrentUtterance(textLocator)
            }.launchIn(this)
            .let { jobs.add(it) }
    }

    @Volatile
    private var lastSyncedCueKey: String? = null

    /** Records [textLocator] as the cue the view follows. False if it already was. */
    private fun markCueSynced(textLocator: Locator): Boolean {
        val key = textLocator.href.toString() + textLocator.locations.cssSelector
        if (key == lastSyncedCueKey) return false
        lastSyncedCueKey = key
        return true
    }

    /**
     * Steps one cue forward or back across the whole publication, keeping the play state.
     * Returns the cue's locator, or null when nothing moved (e.g. forward on the last cue).
     *
     * Only the channel next/previous come through here. Media-session next/previous keep using the
     * seek-interval [goForward]/[goBackward].
     */
    @OptIn(InternalReadiumApi::class, DelicateReadiumApi::class)
    suspend fun skipToCue(forward: Boolean): Locator? {
        val navigator =
            audioNavigator ?: run {
                PluginLog.w(TAG, "::skipToCue. Navigator not ready.")
                return null
            }
        // Ask the player itself: it reports a seek target at once. `playback` can still hold the
        // pre-seek position, which goToLocator accepts as settled when it is close to the target.
        val (index, time) =
            withMainContext {
                val player = navigator.asMedia3Player()
                player.currentMediaItemIndex to player.currentPosition / 1000.0
            }
        val href =
            navigator.readingOrder.items
                .getOrNull(index)
                ?.href ?: run {
                PluginLog.w(TAG, "::skipToCue. No reading order item at index $index.")
                return null
            }

        val target =
            mediaOverlays.cueStepTarget(href, time, forward) ?: run {
                PluginLog.d(TAG, "::skipToCue. No cue to step to, forward=$forward")
                return null
            }
        val audioLocator = target.skipToAudioLocator
        val textLocator = target.syncTextLocator
        val cueLocator = target.flutterAudioLocator
        if (audioLocator == null || textLocator == null || cueLocator == null) {
            PluginLog.w(TAG, "::skipToCue. Target cue has no audio or text locator: $target")
            return null
        }
        // goToLocator only logs an href outside the reading order, so check here to report no move.
        if (navigator.readingOrder.items.none { it.href == audioLocator.href }) {
            PluginLog.w(TAG, "::skipToCue. Cue audio ${audioLocator.href} is not in the reading order.")
            return null
        }

        // Not goToLocator: this class's override maps text locators, and it drops a failed seek.
        if (skipToLocator(audioLocator) == null) {
            PluginLog.w(TAG, "::skipToCue. Seek to ${audioLocator.href} did not land.")
            return null
        }

        // The cue flow does not reliably fire for a seek while paused, so sync the view here.
        // Marking the cue first lets the flow's later emission of it be skipped. Sync even if the
        // cue was already marked: a restart can start in manual mode, where the view has moved on.
        markCueSynced(textLocator)
        ReadiumReader.epubSyncToLocator(textLocator, false, target.duration)
        decorateCurrentUtterance(textLocator)
        return cueLocator
    }

    @OptIn(InternalReadiumApi::class)
    override fun onCurrentLocatorChanges(locator: Locator) {
        val readingOrderLink = publication.findReadingOrderLink(locator.href)

        val duration = publication.getReadingOrderItemDuration(locator.href)
        val timeOffset = locator.locations.timeWithDuration(duration)

        val mediaOverlay =
            timeOffset?.let { timeOffset ->
                mediaOverlays.firstNotNullOfOrNull {
                    it?.findItemInRange(
                        locator.href,
                        timeOffset,
                    )
                }
            } ?: run {
                PluginLog.d(
                    TAG,
                    "::onCurrentLocatorChanges - no media-overlay item found for locator=$locator, timeOffset=$timeOffset",
                )
                return
            }

        // Get the flutter audio locator from the media-overlay and enrich it with progression
        // total progression from the player's locator.
        val audioLocator =
            mediaOverlay.flutterAudioLocator?.let { fal ->
                fal.copy(
                    locations =
                        fal.locations.copy(
                            fragments = locator.locations.fragments,
                            progression = locator.locations.progression,
                            totalProgression = locator.locations.totalProgression,
                        ),
                )
            }

        if (audioLocator == null) {
            PluginLog.d(TAG, "::onCurrentLocatorChanges - couldn't resolve $locator to audio-locator")

            return
        }

        // Enrichment suspends; preserve cue order even when a later cue already has its owner.
        launch { locatorEmitter.emit(audioLocator, readingOrderLink) }
    }

    override fun storeState(): Bundle {
        // We don't add media-overlays to the state, because they are always restored from the
        // ReadiumReader.currentPublication.
        return super.storeState()
    }

    override suspend fun play(fromLocator: Locator?) {
        if (fromLocator == null) {
            return super.play(fromLocator)
        }

        val audioLocator = anchorUncuedTextLocator(fromLocator)?.let { mapTextLocatorToMediaOverlayLocator(it) }
        if (audioLocator != null) {
            super.play(audioLocator)
        } else {
            PluginLog.d(TAG, "::play: no audio locator found for $fromLocator")
        }
    }

    override suspend fun goToLocator(locator: Locator) {
        seekToLocator(locator)
    }

    suspend fun seekToLocator(locator: Locator): Boolean {
        val audioLocator =
            anchorUncuedTextLocator(locator)?.let { mapTextLocatorToMediaOverlayLocator(it) } ?: run {
                PluginLog.d(TAG, "::seekToLocator - no audio locator found for $locator")
                return false
            }
        super.goToLocator(audioLocator)
        return true
    }

    /** Resolve XHTML targets before same-file fallback guards; seeking does not assign ownership. */
    private suspend fun anchorUncuedTextLocator(locator: Locator): Locator? {
        val href = locator.href
        val textId = locator.getTextId() ?: return locator
        val known =
            mediaOverlays.any { mo ->
                mo?.findItemFromTextId(href, textId) != null || mo?.findItemFromTocHref(href, textId) != null
            }
        if (known) return locator

        val path = href.cleanHref()
        val tree =
            if (xhtmlIdTrees.containsKey(path)) {
                xhtmlIdTrees[path]
            } else {
                publication.xhtmlIdTree(path).also { xhtmlIdTrees[path] = it }
            }
        val cueIds =
            mediaOverlays
                .flatMap { it?.items.orEmpty() }
                .filter { item -> Url.invoke(item.textFile)?.let { path.isEquivalent(it) } == true }
                .map { it.textId }
                .toSet()
        if (tree == null) return locator
        return tree.anchor(locator, textId, cueIds)
    }

    private suspend fun decorateCurrentUtterance(uttLocator: Locator) {
        val decorations = mutableListOf<Decoration>()
        val utteranceStyle = ReadiumReader.decorationStyle.utteranceStyle
        utteranceStyle?.let { style ->
            decorations.add(
                Decoration(
                    id = SYNC_AUDIO_DECORATION_ID_UTTERANCE,
                    locator = uttLocator,
                    style = style,
                ),
            )
        }

        ReadiumReader.applyDecorations(decorations, group = decorationGroup)
    }

    /**
     * Called when decorations (e.g., highlights) need to be updated.
     */
    suspend fun decorationsUpdated() {
        val navigator =
            audioNavigator ?: run {
                PluginLog.d(TAG, "::decorationsUpdated - navigator is null")
                return
            }

        val locator = navigator.currentLocator.value
        val textLocator =
            mediaOverlays
                .firstNotNullOfOrNull { mo ->
                    mo?.findItemFromLocator(locator)
                }?.syncTextLocator ?: run {
                PluginLog.d(TAG, "::decorationsUpdated - didn't find a current text locator")
                return
            }

        decorateCurrentUtterance(textLocator)
    }

    override fun onEnded() {
        launch {
            ReadiumReader.applyDecorations(listOf(), group = decorationGroup)
        }
    }

    @OptIn(InternalReadiumApi::class)
    private fun mapTextLocatorToMediaOverlayLocator(locator: Locator): Locator? {
        // Only allow the imprecise resource-first fallback when navigating into a
        // *different* resource than the one currently playing — an uncued anchor
        // within the current chapter must not rewind audio. See issue #139.
        val curAudioLoc = audioNavigator?.currentLocator?.value
        val curTextFile: String? =
            if (curAudioLoc != null) {
                val duration = publication.getReadingOrderItemDuration(curAudioLoc.href)
                val timeOffset = curAudioLoc.locations.timeWithDuration(duration) ?: 0.seconds
                mediaOverlays.firstNotNullOfOrNull { mo -> mo?.findItemInRange(curAudioLoc.href, timeOffset) }?.textFile
            } else {
                null
            }
        val crossResource = curTextFile == null || curTextFile != locator.href.path

        // A boundary cue can use the preceding audio file. Prefer a text anchor
        // only if it identifies one audio file; otherwise keep the normal lookup.
        val timeOffsetFromFragment = locator.locations.time
        val unambiguousItem = FlutterMediaOverlay.findUnambiguousItemFromTextId(mediaOverlays, locator)
        val mediaOverlay =
            unambiguousItem ?: mediaOverlays.firstNotNullOfOrNull { mo ->
                mo?.findItemFromLocator(locator, allowResourceFallback = crossResource)
            }

        val syncAudioLocator =
            mediaOverlay?.skipToAudioLocator ?: run {
                PluginLog.w(
                    TAG,
                    "::mapTextLocatorToMediaOverlayLocator couldn't resolve $locator to a media overlay with an audio locator",
                )
                return null
            }

        val timeOffsetFromProgression =
            locator.progression
                ?.let { progression -> mediaOverlay.readingOrderItemDuration * progression }
                ?.seconds
        if (timeOffsetFromProgression == null && timeOffsetFromFragment == null) {
            PluginLog.d(
                TAG,
                "::mapTextLocatorToMediaOverlayLocator couldn't find time offset from $locator, return $syncAudioLocator",
            )
            return syncAudioLocator
        }

        if (timeOffsetFromProgression != null && timeOffsetFromFragment != null && timeOffsetFromProgression != timeOffsetFromFragment) {
            PluginLog.d(
                TAG,
                "::mapTextLocatorToMediaOverlayLocator - time offset from both progression $timeOffsetFromProgression and time fragment $timeOffsetFromFragment but they differ",
            )
        }

        // Preserve the saved audio time when its text anchor identifies the track.
        val timeOffset =
            if (unambiguousItem != null && timeOffsetFromFragment != null) {
                timeOffsetFromFragment
            } else {
                timeOffsetFromProgression ?: timeOffsetFromFragment ?: Duration.ZERO
            }

        val updateSyncAudioLocator = syncAudioLocator.copyWithTimeFragment(timeOffset)

        PluginLog.d(TAG, "::mapTextLocatorToMediaOverlayLocator - $locator to $updateSyncAudioLocator")
        return updateSyncAudioLocator
    }

    override fun dispose() {
        launch {
            ReadiumReader.applyDecorations(listOf(), group = decorationGroup)
        }

        super.dispose()
    }

    companion object {
        fun restoreState(
            publication: Publication,
            mediaOverlays: List<FlutterMediaOverlay?>,
            timebasedListener: TimebasedListener,
            state: Bundle,
        ): SyncAudiobookNavigator {
            val initialLocator =
                state
                    .getString(CURRENT_TIMEBASE_LOCATOR_KEY)
                    ?.let { json -> Locator.fromJSON(JSONObject(json)) }
            val preferences =
                state
                    .getString(AUDIO_PREFERENCES_KEY)
                    ?.let { json -> FlutterAudioPreferences.fromJSON(json) }
                    ?: FlutterAudioPreferences()

            return SyncAudiobookNavigator(
                publication,
                mediaOverlays,
                timebasedListener,
                initialLocator,
                preferences,
            )
        }
    }
}
