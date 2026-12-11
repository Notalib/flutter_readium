**Web: TTS skip-back at a chapter's first paragraph now goes to the previous chapter.**
It jumped to the last paragraph of the same chapter instead, because upstream's content iterator wraps a negative index to the end of the resource.
