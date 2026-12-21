package dk.nota.flutterreadium.navigators

import android.os.Bundle
import android.view.ViewGroup
import androidx.fragment.app.FragmentManager
import dk.nota.flutterreadium.FlutterEpubPreferences
import dk.nota.flutterreadium.PluginLog
import dk.nota.flutterreadium.ReaderFontFamily
import dk.nota.flutterreadium.ReadiumReader
import dk.nota.flutterreadium.ReadiumReaderWidget.Companion.NAVIGATOR_FRAGMENT_TAG
import dk.nota.flutterreadium.addNavigatorFragment
import dk.nota.flutterreadium.fragments.EpubReaderFragment
import dk.nota.flutterreadium.models.EpubReaderViewModel
import dk.nota.flutterreadium.removeFromParentFragmentManager
import dk.nota.flutterreadium.throttleLatest
import dk.nota.flutterreadium.withMainContext
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import org.json.JSONObject
import org.readium.r2.navigator.Decoration
import org.readium.r2.navigator.epub.EpubNavigatorFactory
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.publication.Link
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.publication.Publication
import org.readium.r2.shared.util.AbsoluteUrl
import kotlin.time.Duration.Companion.milliseconds

private const val TAG = "EpubNavigator"
private const val CURRENT_VISUAL_LOCATOR_KEY = "currentVisualCurrentLocator"

private const val EPUB_PREFERENCES_KEY = "epubPreferences"

private const val CURRENT_DECORATION_LIST_KEY = "currentDecorationsList"

private const val DISABLE_PAGE_TURNS_WHILE_SCROLLING_KEY = "disablePageTurnsWhileScrolling"

/**
 * EpubNavigator is a wrapper around the EpubReaderFragment and provides methods to interact with it.
 * It also listens to events from the fragment and forwards them to the VisualListener.
 */
@ExperimentalCoroutinesApi
@OptIn(ExperimentalReadiumApi::class)
class EpubNavigator :
    BaseNavigator,
    EpubReaderFragment.Listener,
    FlutterVisualNavigator {
    constructor(
        publication: Publication,
        initialLocator: Locator?,
        visualListener: VisualListener,
        initialPreferences: FlutterEpubPreferences = FlutterEpubPreferences(),
        initialDecorations: MutableMap<String, List<Decoration>> = mutableMapOf(),
        fontFamilyDeclarations: List<ReaderFontFamily> = emptyList(),
        disablePageTurnsWhileScrolling: Boolean = false,
    ) : super(publication, initialLocator) {
        this.preferences = initialPreferences
        this.visualListener = visualListener
        this.currentDecorations = initialDecorations
        this.currentVisualLocator = initialLocator
        this.fontFamilyDeclarations = fontFamilyDeclarations
        this.disablePageTurnsWhileScrolling = disablePageTurnsWhileScrolling
    }

    private var currentDecorations: MutableMap<String, List<Decoration>> = mutableMapOf()

    private var fontFamilyDeclarations: List<ReaderFontFamily> = emptyList()

    private var disablePageTurnsWhileScrolling: Boolean = false

    val visualListener: VisualListener

    private var currentVisualLocator: Locator?
        get() = state[CURRENT_VISUAL_LOCATOR_KEY] as? Locator
        set(value) {
            state[CURRENT_VISUAL_LOCATOR_KEY] = value
        }

    /**
     * A VisualListener is used to listen to events from the Visual navigators like EpubNavigator.
     */
    interface VisualListener {
        /**
         * Called when a page has loaded. Note: not necessarily the visible content, since
         * the Readium Navigator preloads neighboring charters.
         */
        fun onPageLoaded()

        /**
         * Called when the current page has changed. Can be a new file or a new page in the
         * same file.
         */
        fun onPageChanged(
            pageIndex: Int,
            totalPages: Int,
            locator: Locator,
        )

        /**
         * Called when an external link has been tapped.
         */
        fun onExternalLinkActivated(url: AbsoluteUrl)

        /**
         * Called when an internal link is about to be followed. `from` is the position before the jump.
         */
        fun onInternalLinkActivated(
            from: Locator?,
            link: Link,
        )

        /**
         * Called when the current locator has changed.
         */
        fun onVisualCurrentLocationChanged(locator: Locator)

        /**
         * Called when the visual reader is ready.
         */
        fun onVisualReaderIsReady()

        /**
         * Called for a native tap that content did not consume: [toggleControls] for a center tap,
         * otherwise an edge tap (whether or not the page turned).
         */
        fun onNativeTap(toggleControls: Boolean) {}
    }

    /**
     * EpubReaderFragment instance used as navigator.
     */
    private var epubNavigator: EpubReaderFragment? = null

    /**
     * Current EPUB preferences.
     */
    var preferences: FlutterEpubPreferences
        get() = state[EPUB_PREFERENCES_KEY] as? FlutterEpubPreferences ?: FlutterEpubPreferences()
        set(value) {
            state[EPUB_PREFERENCES_KEY] = value
        }

    /**
     * Current locator in the EPUB navigator.
     */
    override val currentLocator
        get() = epubNavigator?.currentLocator

    /**
     * Checks when the fragment starts and is safe to use.
     */
    override suspend fun initNavigator() {
        epubNavigator =
            EpubReaderFragment().apply {
                vm =
                    EpubReaderViewModel().apply {
                        navigatorFactory = EpubNavigatorFactory(publication)
                        locator = this@EpubNavigator.initialLocator
                        preferences = this@EpubNavigator.preferences
                        fontFamilyDeclarations = this@EpubNavigator.fontFamilyDeclarations
                        disablePageTurnsWhileScrolling = this@EpubNavigator.disablePageTurnsWhileScrolling
                    }
                listener = this@EpubNavigator
            }
    }

    /**
     * Attach the EPUB navigator fragment to the given FragmentManager and ViewGroup.
     */
    override fun attachNavigator(
        fragmentManager: FragmentManager,
        viewGroup: ViewGroup,
    ) {
        val navigator = epubNavigator ?: return
        launch {
            fragmentManager.addNavigatorFragment(viewGroup, navigator, NAVIGATOR_FRAGMENT_TAG)
        }
    }

    /**
     * Go to a specific locator in the EPUB navigator, this does not scroll to the locator position.
     */
    suspend fun go(
        locator: Locator,
        animated: Boolean,
        segmentDuration: Double? = null,
    ): Boolean {
        val navigator = epubNavigator
        if (navigator == null) {
            PluginLog.w(TAG, "::go - epubNavigator is null!")
            return false
        }

        PluginLog.d(TAG, "::go $locator animated:$animated")

        return withMainContext {
            afterFragmentStarted(navigator)
            segmentDuration?.takeIf { it > 0 }?.let {
                navigator.evaluateJavascript("window.flutterReadium.setSegmentDuration(${it * 1000.0})")
            }

            // Signal the comic helper that narration is active so it exits explore mode on the
            // first cue and navigates to the panel normally. No-op on non-comic pages.
            navigator.evaluateJavascript("window.comicBookPage?.onNarrationCue?.();")

            if (!navigator.go(locator, animated)) {
                PluginLog.w(TAG, "::go -  FAILED!")
                return@withMainContext false
            }

            PluginLog.d(TAG, "::go - returned true")

            return@withMainContext true
        }
    }

    override suspend fun scrollToProgression(progression: Double) {
        val navigator =
            epubNavigator ?: run {
                PluginLog.w(TAG, "::scrollToProgression - epubNavigator is null")

                return
            }

        navigator.scrollToProgression(progression)
    }

    /**
     * Update EPUB navigator preferences.
     */
    suspend fun updatePreferences(flutterEpubPreferences: FlutterEpubPreferences) {
        PluginLog.d(TAG, "::updatePreferences")

        val oldPreferences = preferences
        val navigator =
            epubNavigator ?: run {
                PluginLog.d(TAG, "::updatePreferences - tried to update without a navigator")
                preferences = flutterEpubPreferences
                return
            }

        try {
            navigator.updatePreferences(flutterEpubPreferences)

            preferences = flutterEpubPreferences
            // `disableSynchronization` now seeds the unified runtime narration-sync flag.
            // Only act on an actual transition so an unrelated preference push (e.g. font
            // change) does not clobber a manual-mode override set via setNarrationSyncEnabled.
            // Re-enabling triggers the catch-up to the last cue via resyncAfterManualMode().
            if (oldPreferences.disableSynchronization != flutterEpubPreferences.disableSynchronization) {
                ReadiumReader.setNarrationSyncEnabled(flutterEpubPreferences.disableSynchronization != true)
            }
        } catch (ex: Exception) {
            PluginLog.e(TAG, "::updatePreferences - error applying EpubPreferences: $ex")
        }
    }

    override fun setupNavigatorListeners() {
        val navigator =
            epubNavigator ?: run {
                PluginLog.e(TAG, "::setupNavigatorListeners - epubNavigator is null this should never happen")
                return
            }

        val currentLocator = navigator.currentLocator
        if (currentLocator != null) {
            currentLocator
                .throttleLatest(100.milliseconds)
                .distinctUntilChanged()
                .onEach { locator ->
                    onCurrentLocatorChanges(locator)
                    currentVisualLocator = locator
                }.launchIn(this)
                .let { jobs.add(it) }
        } else {
            PluginLog.w(TAG, "::setupNavigatorListeners - currentLocator is null - navigator not ready?")
        }
    }

    override fun storeState(): Bundle =
        Bundle().apply {
            putString(
                CURRENT_VISUAL_LOCATOR_KEY,
                currentVisualLocator?.toJSON()?.toString(),
            )

            currentDecorations.takeIf { it.isNotEmpty() }?.let { decorations ->
                val decorationBundle = Bundle()

                decorations.forEach { (key, value) ->
                    decorationBundle.putParcelableArrayList(
                        key,
                        ArrayList(value),
                    )
                }

                putBundle(CURRENT_DECORATION_LIST_KEY, decorationBundle)
            }

            putString(
                EPUB_PREFERENCES_KEY,
                Json.encodeToString(FlutterEpubPreferences.serializer(), preferences),
            )
            putBoolean(
                DISABLE_PAGE_TURNS_WHILE_SCROLLING_KEY,
                disablePageTurnsWhileScrolling,
            )
        }

    override fun onPageLoaded() {
        PluginLog.d(TAG, "::onPageLoaded")

        visualListener.onPageLoaded()

        notifyIsReady()

        launch {
            forEachCurrentGroup(currentDecorations) { group, decorations ->
                epubNavigator?.applyDecorations(
                    decorations = decorations,
                    group = group,
                )
            }
        }
    }

    private var hasNotifiedIsReady = false

    /**
     * Notify that the navigator is ready only once.
     */
    private fun notifyIsReady() {
        if (hasNotifiedIsReady) return

        hasNotifiedIsReady = true
        visualListener.onVisualReaderIsReady()
        setupNavigatorListeners()
    }

    override fun onPageChanged(
        pageIndex: Int,
        totalPages: Int,
        locator: Locator,
    ) {
        visualListener.onPageChanged(pageIndex, totalPages, locator)

        // No decoration clear on href change: the toolkit scopes decorations per resource href,
        // and a clear racing with the re-apply in onPageLoaded wipes the new page's highlights.
        launch {
            currentVisualLocator = locator
        }
    }

    override fun onNativeTap(toggleControls: Boolean) {
        visualListener.onNativeTap(toggleControls)
    }

    override fun onExternalLinkActivated(url: AbsoluteUrl) {
        visualListener.onExternalLinkActivated(url)
    }

    override fun onInternalLinkActivated(
        from: Locator?,
        link: Link,
    ) {
        visualListener.onInternalLinkActivated(from, link)
    }

    override fun onCurrentLocatorChanges(locator: Locator) {
        visualListener.onVisualCurrentLocationChanged(locator)
    }

    override fun dispose() {
        super.dispose()

        launch {
            epubNavigator?.let { fragment ->
                fragment.removeFromParentFragmentManager()
            }

            coroutineContext.cancelChildren()
            epubNavigator = null
        }

        state.clear()
    }

    suspend fun evaluateJavascript(script: String): String? {
        val navigator = epubNavigator
        if (navigator == null) {
            PluginLog.w(TAG, "::evaluateJavascript - epubNavigator is null!")
            return null
        }

        afterFragmentStarted(navigator)
        return withMainContext {
            navigator.evaluateJavascript(script)
        }
    }

    /**
     * Navigate backward. Readium component handles RTL / LTR
     */
    override suspend fun goBackward(animated: Boolean) {
        val navigator = epubNavigator
        if (navigator == null) {
            PluginLog.w(TAG, "::goBackward - epubNavigator is null!")
            return
        }

        withMainContext {
            PluginLog.d(TAG, "::goBackward")
            // Explicit page command: only an accepted turn counts as the user taking control.
            if (navigator.goBackward(animated)) {
                ReadiumReader.enterManualModeIfNarrating("goBackward")
            }
        }
    }

    /**
     * Navigate forward. Readium component handles RTL / LTR
     */
    override suspend fun goForward(animated: Boolean) {
        val navigator = epubNavigator
        if (navigator == null) {
            PluginLog.w(TAG, "::goForward - epubNavigator is null!")
            return
        }

        withMainContext {
            PluginLog.d(TAG, "::goForward")
            // Explicit page command: only an accepted turn counts as the user taking control.
            if (navigator.goForward(animated)) {
                ReadiumReader.enterManualModeIfNarrating("goForward")
            }
        }
    }

    private suspend fun afterFragmentStarted(navigator: EpubReaderFragment) {
        if (!navigator.started.value) {
            navigator.started.first { it }
        }

        navigator.pageLoaded.first { it }
    }

    suspend fun firstVisibleElementLocator(): Locator? {
        val navigator =
            epubNavigator ?: run {
                PluginLog.w(TAG, "::firstVisibleElementLocator - epubNavigator is null!")
                return null
            }

        return withMainContext {
            navigator.firstVisibleElementLocator()
        }
    }

    suspend fun applyDecorations(
        decorations: List<Decoration>,
        group: String,
    ) {
        val navigator =
            epubNavigator ?: run {
                PluginLog.w(TAG, "::applyDecorations: navigator is null")
                return
            }

        withMainContext {
            PluginLog.d(TAG, "::applyDecorations: $decorations for group:$group")

            // The toolkit diffs by id and emits an update only for the new href, so a decoration
            // that keeps its id but moves to another resource (e.g. TTS) stays in the old one.
            val previousHrefs = currentDecorations[group].orEmpty().associate { it.id to it.locator.href }
            if (decorations.any { d -> previousHrefs[d.id]?.let { it != d.locator.href } == true }) {
                navigator.applyDecorations(emptyList(), group)
            }
            navigator.applyDecorations(decorations, group)

            if (decorations.isNotEmpty()) {
                currentDecorations[group] = decorations
                ensureDecorationListener(navigator, group)
            } else {
                currentDecorations.remove(group)
            }
        }
    }

    // NOTE: Image-tap (onImageTapped) is NOT implemented on Android.
    // The kotlin-toolkit's EpubReaderFragment / DecorableNavigator.Listener does not
    // expose a targetElement equivalent to swift-toolkit's ImageContentElement SPI.
    // Implementing image-tap on Android is a tracked follow-up item.

    private val registeredDecorationGroups = mutableSetOf<String>()

    private fun ensureDecorationListener(
        navigator: EpubReaderFragment,
        group: String,
    ) {
        if (registeredDecorationGroups.contains(group)) return
        registeredDecorationGroups.add(group)

        navigator.addDecorationListener(
            group,
            object : org.readium.r2.navigator.DecorableNavigator.Listener {
                override fun onDecorationActivated(event: org.readium.r2.navigator.DecorableNavigator.OnActivatedEvent): Boolean {
                    PluginLog.d(TAG, "::onDecorationActivated: ${event.decoration.id} in group ${event.group}")
                    val channel =
                        dk.nota.flutterreadium.ReadiumReader.currentReaderWidget
                            ?.channel ?: return false
                    channel.onDecorationInteraction(
                        decorationId = event.decoration.id,
                        group = event.group,
                        type = "tap",
                        locator = event.decoration.locator,
                    )
                    return true
                }
            },
        )
    }

    /**
     * Go to a specific locator in the EPUB navigator, this scrolls to the locator position if needed.
     */
    override suspend fun goToLocator(
        locator: Locator,
        animated: Boolean,
        segmentDuration: Double?,
    ): Boolean =
        withMainContext {
            go(locator, animated, segmentDuration)
        }

    /**
     * When synchronization is disabled, we store the last locator that was attempted to be synced to, so that we can sync to it when synchronization is re-enabled.
     */
    private var lastSyncLocator: Locator? = null

    /**
     * When synchronization is disabled, we store the last segment duration that was attempted to be synced to, so that we can sync to it when synchronization is re-enabled.
     */
    private var lastSyncSegmentDuration: Double? = null

    suspend fun syncToLocator(
        locator: Locator,
        animated: Boolean,
        segmentDuration: Double?,
    ) {
        // Manual-mode gating is centralized on [ReadiumReader.narrationSyncEnabled] in
        // [ReadiumReader.syncVisualToLocator]; this method only runs when sync is enabled.
        lastSyncLocator = locator
        lastSyncSegmentDuration = segmentDuration

        // For Nota comics (EPUB + MediaOverlay) the panel pan is driven by goToLocator:
        // the locator carries the panel element id as its fragment/cssSelector, so the
        // toolkit emits `readium.scrollToId(...)`, which the NotaComicBook helper
        // intercepts and animates using the segment duration set in [go]. No explicit
        // gotoComicFrame call is needed here.
        goToLocator(locator, animated, segmentDuration)
    }

    /**
     * Records the latest audio-cue locator without navigating, so that a later catch-up
     * ([resyncAfterManualMode]) can jump to the current cue. Called while in manual mode.
     */
    fun recordDeferredSync(
        locator: Locator,
        segmentDuration: Double?,
    ) {
        lastSyncLocator = locator
        lastSyncSegmentDuration = segmentDuration
    }

    /**
     * Called when narration stops (not paused). Clears any deferred-sync state and tells
     * the comic overlay to animate back to the full-page view so the user can browse freely.
     * Distinct from [resyncAfterManualMode] which replays the last cue.
     */
    suspend fun exitNarrationMode() {
        PluginLog.d(TAG, "::exitNarrationMode")
        lastSyncLocator = null
        lastSyncSegmentDuration = null
        evaluateJavascript("window.comicBookPage?.exitNarrationMode?.();")
    }

    /**
     * Re-positions the visual reader to the last known audio-cue locator after exiting manual mode.
     * Called by [ReadiumReader.setNarrationSyncEnabled] when re-enabling sync.
     */
    suspend fun resyncAfterManualMode() {
        val locator =
            lastSyncLocator ?: run {
                PluginLog.d(TAG, "::resyncAfterManualMode - no lastSyncLocator stored")
                return
            }
        PluginLog.d(TAG, "::resyncAfterManualMode - catching up to $locator")
        // Clear the JS-side manual-override flag so the next pinch re-enters manual
        // mode. No-op (optional chaining) on non-comic pages.
        evaluateJavascript("window.comicBookPage?.clearManualOverride?.();")
        syncToLocator(locator, false, lastSyncSegmentDuration)
    }

    companion object {
        fun restoreState(
            publication: Publication,
            listener: VisualListener,
            state: Bundle,
        ): EpubNavigator {
            val locator =
                state
                    .getString(CURRENT_VISUAL_LOCATOR_KEY)
                    ?.let { json -> Locator.fromJSON(JSONObject(json)) }
            val preferences =
                state
                    .getString(EPUB_PREFERENCES_KEY)
                    ?.let { string -> Json.decodeFromString<FlutterEpubPreferences>(string) }
                    ?: FlutterEpubPreferences()
            val disablePageTurnsWhileScrolling =
                state.getBoolean(DISABLE_PAGE_TURNS_WHILE_SCROLLING_KEY)

            val currentDecorations = mutableMapOf<String, List<Decoration>>()
            state.getBundle(CURRENT_DECORATION_LIST_KEY)?.let { bundle ->
                for (key in bundle.keySet()) {
                    val list: ArrayList<Decoration>? = bundle.getParcelableArrayList(key)
                    if (list != null) currentDecorations[key] = list
                }
            }

            PluginLog.d(TAG, "::restoreState - locator: $locator, preferences: $preferences")

            return EpubNavigator(
                publication,
                locator,
                listener,
                preferences,
                currentDecorations,
                disablePageTurnsWhileScrolling = disablePageTurnsWhileScrolling,
            )
        }
    }
}

/**
 * Runs [block] for each group in [groups], reading the group's value just before its call.
 * [block] may suspend while another caller adds or removes groups, so iterating the map directly
 * throws ConcurrentModificationException, and iterating a snapshot of entries re-applies a group
 * that was cleared in the meantime.
 */
internal suspend fun <T> forEachCurrentGroup(
    groups: Map<String, T>,
    block: suspend (group: String, value: T) -> Unit,
) {
    for (group in groups.keys.toList()) {
        val value = groups[group] ?: continue
        block(group, value)
    }
}
