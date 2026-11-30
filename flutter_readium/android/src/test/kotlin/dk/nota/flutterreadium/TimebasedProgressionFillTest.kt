package dk.nota.flutterreadium

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.readium.r2.shared.publication.Href
import org.readium.r2.shared.publication.Link
import org.readium.r2.shared.publication.LocalizedString
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.publication.Manifest
import org.readium.r2.shared.publication.Metadata
import org.readium.r2.shared.publication.Publication
import org.readium.r2.shared.util.Url
import org.readium.r2.shared.util.mediatype.MediaType
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
internal class TimebasedProgressionFillTest {
    private fun audiobook(vararg durations: Double?) =
        Publication(
            Manifest(
                metadata =
                    Metadata(
                        localizedTitle = LocalizedString("Audiobook"),
                        conformsTo = setOf(Publication.Profile.AUDIOBOOK),
                    ),
                readingOrder =
                    durations.mapIndexed { index, duration ->
                        Link(Href("track${index + 1}.mp3")!!, mediaType = MediaType.MP3, duration = duration)
                    },
            ),
        )

    // Shaped like Dart's locatorFromLink(tocLink): a `t=` fragment but no progressions.
    private fun tocLocator(
        href: String,
        time: Int,
        progression: Double? = null,
        totalProgression: Double? = null,
    ) = Locator(
        href = Url(href)!!,
        mediaType = MediaType.MP3,
        locations =
            Locator.Locations(
                fragments = listOf("t=$time"),
                progression = progression,
                totalProgression = totalProgression,
                position = 2,
            ),
    )

    @Test
    fun fillsBothProgressionsFromTimeAndReadingOrderDurations() {
        val pub = audiobook(10.0, 44.0, 80.0)

        val start = pub.withTimebasedProgressions(tocLocator("track2.mp3", 0)).locations
        assertEquals(0.0, start.progression!!, 1e-9)
        assertEquals(10.0 / 134.0, start.totalProgression!!, 1e-9)

        val middle = pub.withTimebasedProgressions(tocLocator("track2.mp3", 22)).locations
        assertEquals(0.5, middle.progression!!, 1e-9)
        assertEquals(32.0 / 134.0, middle.totalProgression!!, 1e-9)
    }

    @Test
    fun keepsProgressionsThatAreAlreadySet() {
        val locator = tocLocator("track2.mp3", 22, progression = 0.25, totalProgression = 0.75)

        assertSame(locator, audiobook(10.0, 44.0, 80.0).withTimebasedProgressions(locator))
    }

    @Test
    fun leavesProgressionsNullWhenDurationsAreUnknown() {
        val pub = audiobook(10.0, null, 80.0)

        val missingTrack = pub.withTimebasedProgressions(tocLocator("track2.mp3", 0)).locations
        assertNull(missingTrack.progression)
        assertNull(missingTrack.totalProgression)

        val knownTrack = pub.withTimebasedProgressions(tocLocator("track3.mp3", 40)).locations
        assertEquals(0.5, knownTrack.progression!!, 1e-9)
        assertNull(knownTrack.totalProgression)
    }

    @Test
    fun clampsTimePastTheTrackEnd() {
        val locations = audiobook(10.0, 44.0).withTimebasedProgressions(tocLocator("track1.mp3", 15)).locations

        assertEquals(1.0, locations.progression!!, 1e-9)
        assertEquals(10.0 / 54.0, locations.totalProgression!!, 1e-9)
    }

    @Test
    fun leavesLocatorsWithoutTimeUnchanged() {
        val locator = Locator(href = Url("track2.mp3")!!, mediaType = MediaType.MP3)

        assertSame(locator, audiobook(10.0, 44.0).withTimebasedProgressions(locator))
    }
}
