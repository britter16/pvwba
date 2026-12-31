# PVWBA · Viewport-adaptive 360° video streaming

**Predictive Viewport-Weighted Bit Allocation** is a JavaScript library for allocating bits across 360° video tiles. It includes an HEVC (H.265) encoder pipeline, a Media over QUIC (MoQ) relay example and a WebCodecs player. Give it a viewer’s recent yaw and pitch samples, a table of encoded sizes and reconstruction errors, and a byte limit. It returns one rendition per tile for the next half second.

The whole sphere stays available. Two viewers at the same point in a recording can spend their budgets on different parts of the scene. The encoder measures how much extra detail a rendition preserves. The selector uses the viewer’s motion to estimate where that detail will be visible.

[Selector API](docs/selector.md) · [Encoder](encoder/README.md) · [Local streaming](docs/streaming.md) · [Benchmarks](benchmarks/README.md)

## Select a group

Use Node.js 24. From the repository root, run `npm run example`. To use the selector in another local project, run `npm install /path/to/pvwba` there. The package includes the dependency-free selector and a sample guide. The full checkout adds media, streaming tools, an encoder and benchmark data.

```js
import { readFileSync } from 'node:fs'
import { geometry, History } from 'pvwba'

const { readGuide, allocator } = geometry(8)
const guide = readGuide(readFileSync(new URL(import.meta.resolve('pvwba/guide.bin'))))
const select = allocator(guide)

const view = new History()
view.add(0, 177, -4)
view.add(100, -179, -5)

const group = 0
const limitBytes = 105876
const plan = select(view.at(100), group, limitBytes, 390 / 344)
console.log(plan) // 00000000561001145610011410000000
```

This example crosses the ±180° seam and selects 105,838 bytes of video. The 8 × 4 grid yields a 32-character string of level indices, starting at the upper left in row-major order. Preserve leading zeros. The limit covers compressed video for ten pictures. Deduct other costs before calling the selector.

## How the allocator works

1. **Predict visibility.** Estimate angular velocity from recent yaw and pitch. Project several plausible future views onto the sphere. Sudden changes put more weight on nearby and recently visible directions.
2. **Score each rendition.** Weight measured luma errors within each tile by predicted visibility. The seven HEVC choices vary in resolution and quantization.
3. **Fit the budget.** A multiple-choice knapsack solver keeps combinations that trade lower error for more bytes. It minimizes predicted error subject to the group limit. If even the cheapest complete plan is too large, selection fails.

<p align="center">
  <img src="docs/grid.gif" width="432" alt="The white viewport outline moves across an 8 by 4 panorama. Green marks where the selector spends more bytes." />
</p>

The [guide format](docs/selector.md#guide-format) separates the algorithm from the codec. Changing the ladder, codec, source or grid requires new measurements. The included encoder, media and player use HEVC (H.265).

## Stream through a MoQ relay

Run the local example from the repository root with Node.js 24 and npm.

```sh
npm ci --prefix server
npm run dev
```

Open [the loopback player](http://127.0.0.1:4174/), choose **Play HEVC** and drag the panorama or the tile map. Switch the budget between 1.5, 2 (default), 3, 5 and 10 Mb/s while it plays. **Test transport** exercises the same selection and media path without decoding. The [player](player/README.md) needs one WebCodecs decoder per tile for video.

The [publisher](server/README.md) paces a prerecorded ten-second loop at 20 fps. Each viewer sends choices upstream through a dedicated relay connection. Both hops use MoQ Lite 07 over QMux on WebSocket (TCP). The example excludes live capture, real-time encoding and native QUIC.

To try your own 2:1 recording, install the [encoder prerequisites](encoder/README.md#quick-start), stop the running example and use a fresh output directory.

```sh
python3 encoder/encode.py input.mov media/custom --tiles 32
npm run dev -- --media media/custom
```

## How often did the tiles help?

At **2 Mb/s**, the 32-tile plan reduced pooled viewport luma mean squared error (MSE) by **25.4%** against the best of five full-panorama HEVC encodes. It won 18 of 24 simulated viewing paths on one ten-second ski recording. On the four stress paths combined, error **increased by 0.36%**. A sharp reversal can expose tiles that received fewer bytes.

| Nominal budget | Panorama | PVWBA | Lower pooled luma MSE | Paths won |
| ---: | ---: | ---: | ---: | ---: |
| 1 Mb/s | 0.984 Mb/s | 0.983 Mb/s | 7.2% | 18/24 |
| 1.5 Mb/s | 1.374 Mb/s | 1.372 Mb/s | 17.5% | 18/24 |
| **2 Mb/s** | **1.855 Mb/s** | **1.854 Mb/s** | **25.4%** | **18/24** |
| 3 Mb/s | 2.747 Mb/s | 2.745 Mb/s | 29.4% | 20/24 |

Each row covers 4,800 paired views. Rates combine measured payloads with modeled delivery costs. These results describe pixel error on this recording. They cannot establish perceived quality, equivalent bandwidth savings or end-to-end latency.

<p align="center">
  <img src="docs/comparison.gif" width="432" alt="The same pan at a modeled 1 Mb/s. Full-panorama HEVC appears above the selected HEVC tiles." />
</p>

This 1 Mb/s example shows a separate pan. Across the scored paths at that budget, the average gain was smaller and the four stress paths together had 10.2% higher error. See [methodology and per-path data](benchmarks/README.md).

## How much does viewport prediction help?

At 2 Mb/s, using motion history lowered pooled error by **30.9%** compared with running the same tile selector on the last known direction alone. The median path gain was 12.7%. Two sustained turns drove most of the pooled gain. See the [prediction and guide experiments](benchmarks/ablations.md) for all four budgets, including where prediction hurt.

## Why 32 tiles?

The default 8 × 4 layout gave the lowest pooled error of the four grids tested at each budget. At 1 Mb/s its advantage over eight tiles was only 0.93%, and eight tiles won 14 of their 24 head-to-head comparisons. Finer grids cost more in headers, keyframes and decoder instances. The [grid study](docs/grid-study.md) covers 8, 32, 50 and 128 tiles.

## Verify the results

| Command | Scope |
| --- | --- |
| `npm test` | Unit tests for the library and local player, plus verification of stored scores |
| `npm run benchmark` | Replay the 32-tile decisions at 1.5, 2 and 3 Mb/s against decoded measurements |
| `npm run grids` | Check all four grids, including the 1 Mb/s comparison |
| `node benchmarks/ablations.mjs` | Compare motion history and four spatial error estimates against three simpler alternatives |
| `npm run test:stream` | Exercise the publisher and relay after installing the server dependencies |
| `python3 -B encoder/test.py` | Test encoding and packaging with the encoder prerequisites |

See [Contributing](CONTRIBUTING.md) and the [style guide](STYLE_GUIDE.md) for change and testing conventions.

## Citation

Use the [software citation](CITATION.cff) and record the exact commit and configuration used in your experiment.

## License and credits

Copyright 2026 Burke Ritter. The original code is licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY.md).

The ski footage is adapted from [360 SKIING MAY 2019](https://commons.wikimedia.org/wiki/File:360_SKIING_MAY_2019.webm) by Medical News Minute, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Changes include trimming, muting, encoding, tiling, reprojection, labels, zooms and pauses. Manrope is distributed under the [SIL Open Font License 1.1](web/Manrope-OFL.txt).
