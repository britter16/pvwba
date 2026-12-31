# PVWBA browser player

The player runs the selector locally, sends one rendition choice per tile every half second and receives a complete panorama bundle every 50 ms. It uses WebCodecs for HEVC (H.265) and projects the decoded mosaic into the current view.

## Run locally

Use Node.js 24 and npm from the repository root.

```sh
npm ci --prefix server
npm run dev
```

Open [the loopback player](http://127.0.0.1:4174/). See [streaming setup](../docs/streaming.md) for direct playback and custom media.

1. Start at **2 Mb/s** with a **235 ms** playout target. Choose **Play HEVC**.
2. Switch the budget during playback. The default is **2 Mb/s**. Select **1.5**, **3**, **5** or **10 Mb/s** without reconnecting. The active value follows the displayed group, so it can lag the requested value by a keyframe interval plus the playout delay. Rates are ceilings. The displayed HEVC media rate is a session average.
3. Drag on the panorama or tile map to pan, or use the arrow keys. Press **Home** or choose **Recenter** to restore the initial view.
4. Try a slow turn followed by a sudden reversal. The map shows the relative byte allocation across tiles. Your view can change between allocation decisions.
5. Choose **Stop** before changing the playout target, mosaic size or reserve. Leaving the tab also closes the connection and releases the decoders.

**Test transport** sends viewport-driven choices and receives encoded media over the same route without decoding it. This isolates transport and selection. It cannot establish playback performance.

## What is measured

- **HEVC media** counts received access-unit bytes over the source timeline. It excludes framing, controls, the guide and transport overhead.
- **Arrival** measures time from scheduled publication to receipt of a complete bundle. **Draw age** ends after the browser submits the projected image. Both exclude camera capture, encoding and display scanout.
- **Within 350 ms** counts submissions whose age plus clock uncertainty stays within the target. Unreliable clock samples earn no credit. Missing ticks and elapsed stalls count toward the denominator. Ticks still inside the playout delay at stop are excluded.
- **Fallback groups** counts substitutions by the publisher. **Missing ticks** counts gaps in the received timeline. An incomplete decode can prevent a draw even when every packet arrived.

The default 2560 × 1280 mosaic and the smaller 1280 × 640 mosaic both resample the decoded tiles. Reducing mosaic size can reduce drawing work without changing the selected streams. The [quality benchmark](../benchmarks/README.md) measures source-relative viewport errors separately.

## Device limits

HEVC support in WebCodecs depends on the browser, operating system and hardware. A successful configuration probe cannot predict the number of decoders a device can sustain. The player uses one per tile. A new [eight-tile package](../encoder/README.md) reduces the decoder count from the default 32. Larger grids may require a higher budget or disabling the 18% reserve.

When a tile misses an output, a newer complete frame can take its place. If one decoder stops producing frames, the receiver replaces that decoder and replays its compressed tiles from the relevant keyframe. Two unsuccessful attempts without progress end playback. The map samples the first displayed mosaic of each group. Before playback and in transport mode, the background is the included ski still.

The player sends rendition choices that can reveal viewing direction to the publisher. The example is intended for loopback use.

## Verify changes

Run `npm test` for deterministic receiver tests and `npm run test:stream` for publisher and relay integration. Check real-device playback separately by panning, stopping and starting again.
