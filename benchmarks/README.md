# Viewport quality benchmark

At a nominal **2 Mb/s**, the 32-tile selector reduced pooled viewport luma mean squared error (MSE) by **25.4%** against the strongest tested full-panorama HEVC encode. It won 18 of 24 paths. The four stress paths together had **0.36% higher error** with tiles.

| Budget | Panorama | Tiles | Pooled MSE reduction | Stress MSE reduction | Paths won |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 Mb/s | 0.984 Mb/s | 0.983 Mb/s | 7.2% | −10.16% | 18/24 |
| 1.5 Mb/s | 1.374 Mb/s | 1.372 Mb/s | 17.5% | −4.65% | 18/24 |
| 2 Mb/s | 1.855 Mb/s | 1.854 Mb/s | 25.4% | −0.36% | 18/24 |
| 3 Mb/s | 2.747 Mb/s | 2.745 Mb/s | 29.4% | 1.14% | 20/24 |

Positive values favor tiles. The stress subset includes rapid rotations and extreme pitch changes. The experiment covers one ten-second recording with simulated motion. It measures decoded pixel error. It cannot establish perceptual quality, equivalent bitrate savings or performance on a cellular network.

See [prediction and guide experiments](ablations.md) for three comparisons that keep the same underlying HEVC tile encodes.

## Check the numbers

Run both commands from the repository root with Node.js 24. Neither requires an encoder, decoder or network connection.

```sh
npm run benchmark
npm run grids
```

- `npm run benchmark` checks the input digests, ranks panorama candidates, replays 4,320 decisions at 1.5, 2 and 3 Mb/s and verifies all 225 rows in [paths.csv](paths.csv). Each plan, group price and aggregated score must match.
- `npm run grids` adds the 1 Mb/s comparison and replays all [four layouts](../docs/grid-study.md). It checks [16 summary rows](grid-results.csv) and [360 per-path results](grid-paths.csv). Filter `tiles` to 32 to reproduce the table above.
- For a faster check of stored choices without rerunning the predictor, use `node benchmarks/verify.mjs`.

The reproducible step begins with measured errors and byte counts. Repeating the pixel measurements from scratch would require the original master, every encoded alternative and the same projection and decoding pipeline.

## How a view was measured

Each path covers 200 pictures at 20 fps. Both versions use identical 390 × 344 camera rays and bilinear samples, scored against the aligned source. The view for each picture uses the pose 200 ms after its source timestamp. Each budget covers 4,800 paired views. Repeated source pictures across paths make these observations correlated.

Every 500 ms the selector sees 73 poses sampled at 60 Hz, ending 150 ms before the group starts. The first path starts at rest and subsequent paths inherit history from the previous one. The selector knows each candidate’s prerecorded payload and quantized reconstruction estimates. Each tile has seven independently encoded HEVC choices with fixed quantizers, no B pictures and zero lookahead.

The unsteered panorama uses fixed latitude weighting, two-pass x265 medium, encoder lookahead and no B pictures. At each budget, the baseline is the single encode with the lowest pooled error across all paths. This gives the panorama the benefit of hindsight when selecting an encode.

| Budget | Tested widths and keyframe intervals | Winning panorama |
| --- | --- | --- |
| 1 Mb/s | 1536, 1920 and 2560 at 1 s | 1920 × 960 at 1 s |
| 1.5, 2 and 3 Mb/s | 1920, 2560 and 3200 at 500 ms, plus 1920 and 2560 at 1 s | 2560 × 1280 at 1 s |

The comparison uses prerecorded choices on both sides. It does not test whether either encoder can produce those choices within a live pipeline’s delay budget.

## Aggregation

Sum the selected tile contributions to get a group’s viewport MSE. Average over the 20 equal-duration groups in each path, then average equally over paths. For pooled panorama error P and tiled error T, the reduction is `100 × (1 − T/P)` percent and the PSNR gain is `10 × log₁₀(P/T)` dB. Averaging path percentages produces a different number. A path counts as a win if its own T is below its P.

## Delivery accounting

Rates are decimal megabits per second over ten seconds. The measured input is compressed video payload. The model adds 128 bytes per panorama picture. For 32 tiles, the model adds these charges.

| Charge | Calculation | Bytes |
| --- | ---: | ---: |
| Frame headers, tile lengths and status | 200 × 260 | 52,000 |
| Selection messages | 20 × 168 | 3,360 |
| One guide with framing | 35,844 + 128 | 35,972 |
| Total | | 91,332 |

Both sides then add 5% for transport. Connection setup, retransmissions and physical radio costs are outside the model.

The `strict` plan used in the table deducts all fixed charges before allocating video. At 2 Mb/s the winning panorama’s compressed payload is 2,183,268 bytes. Adding 25,600 bytes of framing, subtracting 91,332 bytes and dividing by 20 groups gives **105,876 video bytes per group** after rounding down. Every path fits the reference’s ten-second total.

The [path ledger](paths.csv) also includes two sensitivity checks. The `browser` case uses the 3200-wide reference’s mean framed allowance, then subtracts 2,560 bytes per group. The `reserve` case withholds 18% before that deduction. Including the remaining costs after selection can put the `browser` case over the best panorama’s total.

## Evidence files

- [Panorama streams](data/panoramas.csv) lists 15 encodes, keyframe intervals, payloads and digests. [Panorama errors](data/panorama-mse.csv) gives the per-path measurements. The [additional controls](data/grids/panoramas-1mbps.csv) cover 1 Mb/s.
- [Cell errors](data/cells.csv.gz) records contributions to whole-view luma MSE per ten-picture group. Omitted cells contribute zero at every level. Columns follow selector order. For example, `128q43` means 128 × 128 at QP 43.
- [Choices](data/choices.csv.gz) gives each group’s ceiling, payload and 32-digit plan. Keep leading zeros. Group and tile indices start at zero. Prices come from the [quality guide](../media/ski/guide.bin).
- [Poses](data/poses.csv.gz) contains 631 samples per path, with times in milliseconds and angles in degrees. Frame k uses sample `3k + 12`. The four path names starting with `stress` form the stress subset.

Source footage adapted from [360 SKIING MAY 2019](https://commons.wikimedia.org/wiki/File:360_SKIING_MAY_2019.webm) by Medical News Minute, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Trimmed, muted, resampled, tiled, encoded and projected.
