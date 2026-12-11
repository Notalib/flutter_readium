**Web: `totalProgression` no longer runs ahead within long chapters.**
In a chapter spanning several positions, EPUB text locators reported up to almost one position too far, then jumped at each position boundary, because the chapter's progression was added to the current position.
It is now interpolated over the chapter's positions, so it stays inside the reported `position`.
