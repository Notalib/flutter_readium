**Android: tapping an image near the page edge opened the image and turned the page at the same time.**
The tap was reported to `onImageTapped` but still reached the page-turn and controls handling. When `onImageTapped` is set, an image tap now only calls the callback, as on iOS.
An image inside a link now only follows the link and no longer calls `onImageTapped`.
