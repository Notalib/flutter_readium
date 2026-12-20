**Web: EPUB `goToProgression()` now stays in the current resource.**
It treated the value as a fraction of the whole publication, so a chapter timeline at 10% could jump to an earlier chapter. It now goes to that progression in the current resource, as on iOS and Android. Comics and fixed-layout EPUBs keep spanning the publication's pages.
