package dk.nota.flutterreadium

import dk.nota.flutterreadium.models.FlutterMediaOverlay
import dk.nota.flutterreadium.models.FlutterMediaOverlayItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.readium.r2.shared.publication.Href
import org.readium.r2.shared.publication.Link
import org.readium.r2.shared.util.Url
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
internal class PhysicalPageTest {
    private fun item(text: String) =
        FlutterMediaOverlayItem(
            audio = "audio.mp3#t=0,1",
            text = text,
            position = 1,
            tocHref = null,
            title = "",
            readingOrderItemDuration = 10.0,
        )

    private fun page(
        href: String,
        title: String?,
    ) = Link(Href(Url(href)!!), title = title)

    private val pageList =
        listOf(
            page("EPUB/one.xhtml#p21", "21"),
            page("EPUB/two.xhtml#p22", "22"),
            page("EPUB/two.xhtml#utan-titel", null),
        )

    private fun pages(vararg overlays: List<String>): List<String?> = pages(emptyMap(), *overlays)

    private fun pages(
        documentIds: Map<String, List<String>>,
        vararg overlays: List<String>,
    ): List<String?> = pages(pageList, documentIds, *overlays)

    private fun pages(
        pageList: List<Link>,
        documentIds: Map<String, List<String>>,
        vararg overlays: List<String>,
    ): List<String?> =
        overlays
            .map { texts -> FlutterMediaOverlay(texts.map(::item)) }
            .withPhysicalPages(pageList, documentIds)
            .flatMap { it!!.items.map { item -> item.physicalPage } }

    private fun filesToRead(vararg overlays: List<String>): List<String> =
        overlays
            .map { texts -> FlutterMediaOverlay(texts.map(::item)) }
            .textFilesWithUncuedPageBreaks(pageList)

    @Test
    fun `files whose page breaks all have narration cues are not read`() {
        assertEquals(
            emptyList<String>(),
            filesToRead(listOf("EPUB/one.xhtml#p21", "EPUB/one.xhtml#a"), listOf("EPUB/two.xhtml#p22")),
        )
    }

    @Test
    fun `only files with an uncued page break are read`() {
        assertEquals(
            listOf("EPUB/two.xhtml"),
            filesToRead(listOf("EPUB/one.xhtml#p21", "EPUB/one.xhtml#a"), listOf("EPUB/two.xhtml#b")),
        )
    }

    @Test
    fun `a page break without label does not make a file worth reading`() {
        assertEquals(
            emptyList<String>(),
            filesToRead(listOf("EPUB/two.xhtml#p22", "EPUB/two.xhtml#b")),
        )
    }

    @Test
    fun `a page break without a narration cue applies to the text after it`() {
        assertEquals(
            listOf(null, "21"),
            pages(
                mapOf("EPUB/one.xhtml" to listOf("forord", "p21", "a")),
                listOf("EPUB/one.xhtml#forord", "EPUB/one.xhtml#a"),
            ),
        )
    }

    @Test
    fun `an uncued page break at the start of a resource applies to its first text`() {
        assertEquals(
            listOf("21", "22"),
            pages(
                mapOf(
                    "EPUB/one.xhtml" to listOf("p21", "a"),
                    "EPUB/two.xhtml" to listOf("section", "p22", "b"),
                ),
                listOf("EPUB/one.xhtml#a"),
                listOf("EPUB/two.xhtml#b"),
            ),
        )
    }

    @Test
    fun `text before the first page break in a resource keeps the previous page`() {
        assertEquals(
            listOf("21", "21", "22"),
            pages(
                mapOf(
                    "EPUB/one.xhtml" to listOf("p21", "a"),
                    "EPUB/two.xhtml" to listOf("b", "p22", "c"),
                ),
                listOf("EPUB/one.xhtml#a"),
                listOf("EPUB/two.xhtml#b", "EPUB/two.xhtml#c"),
            ),
        )
    }

    @Test
    fun `an item missing from the document ids falls back to an exact page break match`() {
        assertEquals(
            listOf("22", "22"),
            pages(
                mapOf("EPUB/two.xhtml" to listOf("b")),
                listOf("EPUB/two.xhtml#p22", "EPUB/two.xhtml#c"),
            ),
        )
    }

    @Test
    fun `items get the latest page break, also across resources`() {
        assertEquals(
            listOf(null, "21", "21", "21", "22", "22"),
            pages(
                listOf("EPUB/one.xhtml#forord", "EPUB/one.xhtml#p21", "EPUB/one.xhtml#a"),
                listOf("EPUB/two.xhtml#b", "EPUB/two.xhtml#p22", "EPUB/two.xhtml#c"),
            ),
        )
    }

    @Test
    fun `page break id must match the resource`() {
        assertEquals(listOf(null), pages(listOf("EPUB/one.xhtml#p22")))
    }

    @Test
    fun `an uncued page break after the last narrated text carries into the next resource`() {
        assertEquals(
            listOf("21", "21", "22"),
            pages(
                listOf(page("EPUB/one.xhtml#p21", "21"), page("EPUB/one.xhtml#p22", "22")),
                mapOf("EPUB/one.xhtml" to listOf("p21", "a", "p22")),
                listOf("EPUB/one.xhtml#p21", "EPUB/one.xhtml#a"),
                listOf("EPUB/two.xhtml#b"),
            ),
        )
    }

    @Test
    fun `a page break in a resource without narration carries into the next resource`() {
        assertEquals(
            listOf("21", "22", "23"),
            pages(
                listOf(
                    page("EPUB/one.xhtml#p21", "21"),
                    page("EPUB/image.xhtml#p22", "22"),
                    page("EPUB/three.xhtml#p23", "23"),
                ),
                emptyMap(),
                listOf("EPUB/one.xhtml#p21"),
                listOf("EPUB/three.xhtml#b", "EPUB/three.xhtml#p23"),
            ),
        )
    }

    @Test
    fun `text before the first page break of the book has no page`() {
        assertEquals(
            listOf(null, "21"),
            pages(listOf("EPUB/intro.xhtml#a"), listOf("EPUB/one.xhtml#p21")),
        )
    }

    @Test
    fun `page breaks without label keep the current page`() {
        assertEquals(
            listOf("22", "22"),
            pages(listOf("EPUB/two.xhtml#p22", "EPUB/two.xhtml#utan-titel")),
        )
    }

    @Test
    fun `audio locator carries the physical page`() {
        val locator = item("EPUB/one.xhtml#a").copy(physicalPage = "21").flutterAudioLocator!!
        assertEquals("21", locator.locations.otherLocations["physicalPage"])
        assertNull(item("EPUB/one.xhtml#a").flutterAudioLocator!!.locations.otherLocations["physicalPage"])
    }
}
