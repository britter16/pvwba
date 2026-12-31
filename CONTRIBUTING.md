# Contributing to PVWBA

We welcome focused fixes, clearer examples and repeatable comparisons. A small trace showing exactly where a selection goes wrong is particularly useful.

## Set up

Use Node.js 24 and npm from the repository root. The selector and benchmark tools use built-in APIs.

```sh
npm run example
npm test
npm run benchmark
```

For the [local stream](docs/streaming.md), install the pinned dependencies with `npm ci --prefix server`. The [encoder guide](encoder/README.md) lists the Python and FFmpeg prerequisites.

## Describe a problem

- For an allocation issue, include the grid, path, group index, byte ceiling and returned plan. With a custom trace, provide the sample clock, projection and field of view.
- For a playback issue, specify the browser, OS, grid, budget, playout target and steps to reproduce. Mention whether **Test transport** succeeds on the same device.
- For a measurement issue, link the score row and show the calculation that differs. Identify which bytes were measured and which costs were modeled.

Use synthetic poses or data you have the right to share. Remove personal information and private URLs. Keep new media packages separate from `media/ski/`. The bundled prices, guide and banks must stay in sync.

## Test a change

Follow the [style guide](STYLE_GUIDE.md). Include a regression test for each changed behavior. Run `npm test` and choose the additional checks that match the change.

| Area | Checks |
| --- | --- |
| Prediction or allocation | Run `npm run benchmark`. Compare all 24 paths and the stress subset. Verify every group fits its ceiling. |
| Geometry or guide format | Run `npm run grids`. Explain changes in metadata cost, feasible groups and per-path scores. |
| Encoder or packaging | Run `python3 -B encoder/test.py`. Document source rights, generation steps, units and any new hashes. |
| Player, publisher or relay | Run `npm run test:stream`. Use `npm run dev` for a manual check of playback, panning, recovery and stop. Distinguish simulated tests from device observations. |
| Controls or layout | Check touch, keyboard navigation, visible focus and a narrow viewport. Include a screenshot for visual changes. |

The replay checks fail on a changed decision, even if its price still fits. Compare a proposed algorithm against the unchanged evidence. For an intentional benchmark update, explain the new inputs, baseline, methodology and expected differences together.

## Submit a pull request

1. Describe the problem and your approach. Link the relevant issue if one exists.
2. List checks performed, observed differences and remaining limitations.
3. Run `git diff --check` and review new files for size, provenance and accidental personal information.

Submit only work you have the right to contribute. Unless you state otherwise, contributions intentionally submitted for inclusion are under the [Apache License 2.0](LICENSE), as described in Section 5. Identify separately licensed material and preserve its notices.
