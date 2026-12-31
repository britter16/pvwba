# Using the selector

[PVWBA](../README.md) selects one rendition per tile for a group of ten pictures. Supply the same grid, guide and group numbering used to encode the content. Reuse one selector for each guide and keep a separate pose history per viewer.

## A complete selection

Run `npm run example` from the repository root with Node.js 24. This example also works in another ES module project after `npm install /path/to/pvwba`.

```js
import { readFileSync } from 'node:fs'
import { geometry, History } from 'pvwba'

const { readGuide, allocator } = geometry(8)
const guide = readGuide(readFileSync(new URL(import.meta.resolve('pvwba/guide.bin'))))
const select = allocator(guide)
const history = new History()
history.add(0, 177, -4)
history.add(100, -179, -5)

const group = 0
const limitBytes = 105876
const levels = select(history.at(100), group, limitBytes, 390 / 344)
const bytes = [...levels].reduce(
  (total, level, tile) => total + guide.prices[group][7 * tile + Number(level)],
  0
)
console.log({ levels, bytes, limitBytes })
```

The plan is a string of 32 digits. Tile 0 is the upper left of the equirectangular picture, tile 7 the upper right and tile 31 the lower right. Preserve leading zeros.

## Inputs and outputs

Use finite numbers for timestamps, angles and losses. Byte prices and ceilings must be nonnegative safe integers. Aspect must be positive. An explicit horizontal field of view must be greater than 0° and less than 180°.

- `history.add(timeMs, yawDeg, pitchDeg)` records a pose and unwraps longitude across the seam. An equal timestamp replaces the latest observation. Older timestamps are ignored.
- `history.at(timeMs)` returns 73 yaw/pitch pairs, newest first, spaced at 60 Hz. It interpolates between observations and holds the nearest pose outside the observed interval. Add at least one pose before sampling.
- `readGuide(bytes)` parses an `ArrayBuffer` or `Uint8Array`. The included guide is also available at [media/ski/guide.bin](../media/ski/guide.bin). In a browser, pass the result of `await response.arrayBuffer()` for your matching guide.
- `allocator(guide)` returns `select(poses, group, limitBytes, aspect, horizontalFovDeg)`. The current format uses groups 0 through 19. Deduct transport and metadata costs before passing the integer payload ceiling. The default aspect is 390/344. An optional horizontal field of view in degrees overrides the aspect-dependent default. If even the cheapest complete plan exceeds the ceiling, selection throws.
- `makeSolver()` returns `solve(losses, prices, limitBytes)` for custom scoring. Both arrays are in tile-major order with seven entries per tile. Lower loss is better. The result uses the same string format as `select`.
- `fov(aspect)` returns the default projection’s horizontal and vertical half-extents at unit depth. `project(x, y, yaw, pitch, extent)` maps signed screen coordinates, with positive y up, to equirectangular coordinates. It leaves longitude unwrapped so an outline can cross the seam.

## Other tile counts

`geometry(columns)` binds `readGuide`, `allocator` and `makeSolver` to a 2:1 grid. The root exports of those three functions use eight columns.

| Columns | Rows | Tiles | Plan length |
| ---: | ---: | ---: | ---: |
| 4 | 2 | 8 | 8 |
| 8 | 4 | 32 | 32 |
| 10 | 5 | 50 | 50 |
| 16 | 8 | 128 | 128 |

For example, `geometry(10)` expects a 50-tile guide. Bind both the parser and the allocator to the same geometry. Each layout requires independently encoded media and measured costs. See the [encoder](../encoder/README.md) and [grid study](grid-study.md).

## Scoring

The predictor estimates angular velocity and spread from recent pose history. It samples future views and gives some weight to earlier directions and nearby angles. Each predicted pose contributes a 42 × 36 grid of rays. The implementation bins these rays on a 64 × 32 spherical map, raises each bin's mass to 0.75 and sums into the guide's subcells.

For each tile and rendition, multiply the predicted weight of each subcell by its measured error estimate and sum. The solver minimizes the sum of selected losses under the byte ceiling. After each tile, it discards combinations that cost at least as much as another combination with no greater loss. Backpointers recover the plan. This solves the discrete optimization for the given scores. Prediction error and guide quantization still affect the result.

## Guide format

[guide.bin](../media/ski/guide.bin) contains 35,844 bytes. The header is the three ASCII bytes `PVB` and one unsigned byte giving the subcell grid side. The encoder uses 2. The parser accepts 1, 2, 4 or 8. The following offsets apply to the 32-tile guide with four subcells per tile. The remaining arrays both use group, tile, then rendition order, with rendition changing fastest.

| Offset in bytes | Length in bytes | Value |
| ---: | ---: | --- |
| 0 | 4 | Signature and subcell side |
| 4 | 17,920 | 4,480 little-endian unsigned 32-bit costs for the ten frames of each choice |
| 17,924 | 17,920 | Four row-major unsigned 8-bit error samples per choice |

A stored error value `v` becomes `(40 × v / 255)²`. These values guide selection. The verifier scores the chosen plans using independently measured viewport errors.

| Level | Tile edge in pixels | HEVC QP |
| ---: | ---: | ---: |
| 0 | 128 | 43 |
| 1 | 224 | 41 |
| 2 | 320 | 38 |
| 3 | 640 | 31 |
| 4 | 640 | 34 |
| 5 | 640 | 37 |
| 6 | 640 | 40 |

A larger index does not guarantee higher quality. Use the measured prices and error estimates for the actual source. For another codec, produce a new guide and new decoded measurements under the same projection before comparing scores.

See the [benchmark methodology](../benchmarks/README.md) for the timing model, byte accounting and evidence files.
