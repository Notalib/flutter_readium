**iOS and Android: a locator lost its title when the matching table-of-contents entry had no title.**
The plugin overwrote the locator's title with the entry's missing title, so the title the toolkit had set came out empty. It now keeps the existing title in that case.
