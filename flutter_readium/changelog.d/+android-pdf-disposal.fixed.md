**Android PDF navigation no longer hangs when the reader closes during startup.**
Pending navigation and preference updates stop waiting when the reader closes.
`goToLocator` returns `false` if the reader closes before the jump or the PDF navigator rejects it.
