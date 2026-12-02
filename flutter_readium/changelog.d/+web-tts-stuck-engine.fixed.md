**Web: read-aloud no longer races to the end of the book when the browser speech engine is stuck.**
A stuck Chrome `speechSynthesis` ends every utterance instantly without starting it, and the navigator advanced on each one.
It now re-speaks once and then reports `failure` instead of advancing.
