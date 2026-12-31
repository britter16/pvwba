# Choosing a grid

**32 tiles is the default.** The 8 × 4 grid had the lowest pooled viewport luma mean squared error at each of the four budgets in this experiment. That finding is specific to this scene, ladder, predictor, projection and mix of motion. At 1 Mb/s the advantage over eight tiles was small and sensitive to the path mix.

## Pooled error reduction against the best panorama

Positive values mean less error with tiles. Negative values mean the panorama won. Each eligible comparison includes 4,800 paired views, from 24 synthetic viewing paths through the same ten-second clip.

| Grid | Tiles | 1 Mb/s | 1.5 Mb/s | 2 Mb/s | 3 Mb/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 × 2 | 8 | 6.3% | 10.9% | 14.8% | 18.5% |
| **8 × 4** | **32** | **7.2%** | **17.5%** | **25.4%** | **29.4%** |
| 10 × 5 | 50 | −16.2% | 4.9% | 16.8% | 24.0% |
| 16 × 8 | 128 | Infeasible | −87.3% | −23.8% | 4.1% |

At **2 Mb/s**, the 32-tile grid beat eight tiles on 21 of 24 paths and 50 tiles on 23 of 24. Against the panorama it won 18 paths. The 32-tile and 50-tile versions used 1.854 and 1.855 Mb/s after modeled costs. Comparing the two directly, 32 had 10.4% less error than 50.

At **1 Mb/s**, 32 tiles had just 0.93% less pooled error than eight, even though eight tiles won 14 of the 24 head-to-head paths. Leaving out one path at a time changes the relative gain of 32 over eight from −0.43% to +1.51%. This range describes sensitivity to the path mix. Both lost to the panorama on the four stress paths in aggregate. The stress losses were 10.16% with 32 tiles and 4.85% with eight.

The 128-tile grid had only 44,705 video bytes per half second at 1 Mb/s. Its cheapest complete groups required between 51,710 and 62,195 bytes. None of the 20 groups fit. No score is assigned to that combination.

## What changed between grids

Each grid uses independent HEVC encodes from the same 5120 × 2560 master. The tile edge at full resolution is 1280, 640, 512 or 320 pixels. The first three tiers target 20%, 35% and 50% of that edge, rounded to even pixels, at QP 43, 41 and 38. The four full-resolution tiers use QP 31, 34, 37 and 40. All start a closed ten-frame group twice a second.

The same predictor computes a 64 × 32 visibility map. Each tile has four quality subcells. A bin that overlaps multiple subcells distributes its weight by overlap area. Tile boundaries shift between layouts, especially at the equator with an odd number of rows. This experiment compares complete layouts and their measured costs. It does not isolate the effect of the number of partitions from boundary placement or codec efficiency.

For N tiles the nonvideo charge per ten seconds is `200 × (128 + 4 + 4N) + 20 × (128 + 8 + N) + (4 + 20 × 7 × 8N) + 128` bytes. This covers framing, tile lengths and status, requests and one fresh guide. The model adds 5% to all bytes. Subtract the fixed charge from the winning panorama's framed bytes, divide by 20 and round down to obtain the group's video allowance. A finer grid spends more of this allowance on independent access points and recurring headers inside the compressed media.

The [main benchmark](../benchmarks/README.md) describes the camera, prediction lead and five panorama candidates used at 1.5, 2 and 3 Mb/s. At 1 Mb/s the strongest full-path control of the 1536, 1920 and 2560 candidates was 1920 pixels wide. Each budget uses the same winning panorama for all four grids.

## Reproduce the scores

Run `npm run grids` with Node.js 24 on a little-endian machine. The check reads decoded measurements, replays the causal selector, checks prices and limits, and verifies 16 aggregate rows and 360 per-path scores. It also computes the lowest error attainable with hindsight by using realized viewport errors as solver input. That bound has access to the future. It is excluded from all headline figures.

- [Grid summary](../benchmarks/grid-results.csv) gives measured and modeled results, minimum feasible payload and the hindsight bound.
- [Individual paths](../benchmarks/grid-paths.csv) gives both errors for each eligible pair. To compare two grids, match rows by budget and path, then divide their pooled errors.
- [Stream ledger](../benchmarks/data/grids/streams.csv) records tier dimensions, quantizers, payload bytes and SHA-256 digests.
- [Additional panorama measurements](../benchmarks/data/grids/panoramas-1mbps.csv) supplies the 1 Mb/s controls.
- The compressed `*col-errors.f64.gz` files in [the measurement directory](../benchmarks/data/grids) store little-endian float64 contributions in path, group, row-major tile and level order. Sum one chosen level per tile, then average equally over groups and paths. Parser and checks are in [grids.mjs](../benchmarks/grids.mjs).

The [included bank](../media/ski/manifest.json) has 32 tiles. The [other three guides](../benchmarks/data/grids/) support simulation. To stream another grid, run the [encoder](../encoder/README.md) with the desired tile count.
