**iOS and Android: a locator lost its title when the matching table-of-contents entry had no title.**
The plugin overwrote the locator's title with the entry's missing title, so the title the toolkit had set came out empty. It now keeps the existing title, including for media-overlay (sync narration) text locators.
On iOS those overlay locators now also start from the reading-order title, as on Android, and Android overlay locators report no title as `null` instead of an empty string.
