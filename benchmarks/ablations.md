# What does viewport prediction buy?

At a nominal 2 Mb/s the selector using motion history reduced pooled viewport luma mean squared error (MSE) by **30.88%** versus the same tiled selector given only the last observed direction. Across 24 simulated paths, 15 improved, one tied and eight got worse. The median path improvement was 12.68%. Two sustained rotations accounted for about two-thirds of the total error reduction.

This experiment compares different ways to allocate the same 32 HEVC tiles. The [full-panorama comparison](README.md) answers a separate question. Both experiments use one ten-second recording.

## Repeat the comparison

Run from the repository root with Node.js 24. The script uses built-in modules and writes CSV to standard output.

```sh
node benchmarks/ablations.mjs > summary.csv
node benchmarks/ablations.mjs --paths > per-path.csv
diff -u benchmarks/ablations.csv summary.csv
```

The [summary](ablations.csv) has 36 rows across four budgets, three alternatives and three path sets. The path command produces all 288 paired comparisons. The script checks file digests, all 96 full-policy path scores and rates, and the 1,440 individual selections stored for the three higher rates. It starts from measured decoded errors. It does not re-encode or measure network delivery.

## Which inputs matter?

| Budget | Only the latest pose | Tile mean, fixed overhead | Tile mean, smaller guide |
| ---: | ---: | ---: | ---: |
| 1 Mb/s | 16.25% | 1.71% | 0.62% |
| 1.5 Mb/s | 23.91% | 1.17% | −0.002% |
| 2 Mb/s | 30.88% | 2.09% | 1.37% |
| 3 Mb/s | 35.85% | 1.12% | 0.76% |

Each entry is 100 × (1 − full MSE / alternative MSE), pooled over 24 equally long paths. Positive values favor the full selector. The 1.5 Mb/s compact comparison is effectively a tie. The columns are separate comparisons and their gains cannot be added.

- **Latest pose (hold).** Repeat the last observed pose 73 times. This removes both velocity and earlier directions from the forecast. The side views and byte limit stay in place. The direction updates at every decision.
- **Tile mean (mean).** Replace each rendition’s four decoded quadrant error estimates with their arithmetic mean in all four positions. Keep the full guide charge, pose inputs, weights and video limits unchanged.
- **Smaller guide (compact).** Quantize that same mean to one byte using the guide’s square-root scale and decode it again. The guide shrinks from 35,844 to 22,404 bytes. Reallocate the difference to video, an extra 672 bytes in each of 20 groups. This models the cost of a compact guide with the same header and prices. The input comes from already quantized errors. The alternative is simulated in memory.

The solver always selects one rendition per tile. Within a budget, modeled byte ceilings match, although actual payloads vary. At 2 Mb/s the full, latest-pose, mean and compact cases used 1.85386, 1.85321, 1.85396 and 1.85381 Mb/s respectively.

## What drives the result?

At 2 Mb/s, the history advantage over the latest pose was 13.69% across the 20 ordinary paths and 62.56% across the four stress paths. Removing stressGyro and stressWhirl after inspecting the results leaves 14.43% on the other 22 paths. This is a sensitivity check. The two high-error turns can dominate a pooled score.

In contrast, the four quadrant estimates helped on 19 of 24 paths at fixed overhead and 17 of 24 against the compact guide. Against the compact guide they reduced pooled error by 1.74% on ordinary paths but increased it by 0.25% on the stress set.

The selector sees 73 pose samples ending 150 ms before each group. The scoring pose is 200 ms after each source tick. History passes across path boundaries. Columns prefixed with last16 omit the first four groups of each path, so all observations belong to that path. The resulting history advantage at 2 Mb/s was 34.46%. This is a different time window on the same footage.

These are descriptive results for correlated views of a single clip. A wider evaluation needs held-out scenes, real head traces, different prediction horizons and measurements of decode and transport deadlines.
