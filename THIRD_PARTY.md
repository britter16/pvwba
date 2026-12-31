# Media and third-party notices

## Ski footage

[360 SKIING MAY 2019](https://commons.wikimedia.org/wiki/File:360_SKIING_MAY_2019.webm) by [Medical News Minute](https://vimeo.com/341667534) is licensed under [Creative Commons Attribution 3.0 Unported](https://creativecommons.org/licenses/by/3.0/).

This credit covers the source of the ski images in `media/ski/`, `player/map.jpg`, `docs/comparison.gif` and `docs/grid.gif`. Adaptations trim and mute the source, resample frames, encode the panorama and tiles, reproject views and add labels and animated grid overlays. Keep the creator, source link, license and a description of changes with redistributed media. The creator does not endorse this project.

## Typography

The Manrope Project Authors are credited in the supplied license (2018) and embedded font notices (2019). The [SIL Open Font License 1.1](web/Manrope-OFL.txt) accompanies both WOFF files.

## Software and codecs

The selector has no runtime dependencies. The optional local stream uses @moq/net, @moq/qmux, @moq/signals and @moq/clock (MIT or Apache-2.0), esbuild and ws (MIT), and pako (MIT and Zlib). See [the MoQ project](https://github.com/moq-dev/moq) for its source and consult the installed packages for their full notices. The publisher bundles the client locally at runtime.

The encoder requires Python, NumPy and a separately installed FFmpeg build with libx265 and ffprobe. This repository supplies no encoder or decoder binary. Browsers decode the video with their own playback facilities.

The [Apache License 2.0](LICENSE) for the original code includes the contributor patent grant described in Section 3. It provides no permission for patents owned by unrelated codec licensors. Evaluate the software and patent terms relevant to your own encoder, decoder, distribution model and jurisdictions before commercial use.
