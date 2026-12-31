# PVWBA style guide

## JavaScript

Use ES modules and named exports. Keep the selector independent of the DOM, networking and filesystem access. Put browser state in the player. Use Node built-ins for tests and benchmark tooling.

- Follow [.editorconfig](.editorconfig) and [.prettierrc.json](.prettierrc.json). Use two spaces, LF, single quotes, no trailing commas and no optional semicolons.
- Use `camelCase` for functions and variables, `PascalCase` for classes and descriptive lowercase filenames. Keep short mathematical indices local to a loop.
- Write units into names where ambiguity matters, such as `limitBytes`, `leadMs` and `horizontalFovDeg`. Convert units once at an interface. Use integer byte costs and retain precision until displaying results.
- Validate bounds and dimensions before a hot loop. Reuse typed arrays where allocation affects playback or prediction. Explain packed layouts, forecast assumptions and solver invariants near their implementation.
- Treat a plan as text. Preserve leading zeros and exactly one digit per tile in row-major order.

## Streaming and encoding

Keep wall clocks, monotonic timers and source ticks distinct. Validate group indices, level indices, dimensions and lengths at every media boundary. A disconnect must release all tracks and decoders. Close frames even when they arrive late or belong to an obsolete decoder.

Pin streaming dependencies in `server/package-lock.json`. In Python use four spaces and descriptive `snake_case` names. Invoke FFmpeg with an argument array and check its exit status. Stage output separately until the full media package passes validation.

## Player controls

Prefer native controls. Give interactive canvases an accessible name, keyboard controls and visible focus. Pair color with text or shape. Wait for a user action before playing media. Verify dragging and keyboard input on the panorama and map, including across the seam. Check a 375 px viewport and enlarged text.

## Tests and comparisons

Use `node:test` and `node:assert/strict`. Name a test for the invariant it protects and prefer small deterministic fixtures. Selector tests check both the byte ceiling and expected levels. Player tests check final state after success, failure, cancellation and recovery.

Use decimal Mb/s, milliseconds, degrees and bytes. Keep the source, target view, timebase, scoring window and accounting model consistent across quality comparisons. Give the denominator and include losses. Label measured payload, modeled overhead, synthetic motion and device timing separately.

## Documentation

Expand **Predictive Viewport-Weighted Bit Allocation (PVWBA)** at first use in standalone material. Identify the codec as **HEVC (H.265)**. Specify the metric and baseline each time a performance claim could stand alone. A reduction in viewport luma MSE cannot be translated directly into perceived quality or bandwidth savings.
