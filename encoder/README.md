# Encode a 360° clip

Turn ten seconds of equirectangular video into the HEVC tiles, quality guide and manifest used by the [streaming server](../server/). The encoder prepares the clip offline. The player can then request a different rendition of each tile every half second.

To try playback first, use the [included ski package](../media/ski/) with the server's default settings. No encoder is needed for that clip.

## Quick start

Run these commands from the repository root. Install Python 3.10 or newer, FFmpeg with the libx265 encoder, and ffprobe. Both executables must be on your PATH. The commands below use a POSIX shell. Node.js 24 and npm are needed for playback and the integration tests.

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r encoder/requirements.txt
ffmpeg -hide_banner -h encoder=libx265
ffprobe -version
```

Use an upright 2:1 panorama with square pixels and at least ten seconds of video. Start with a local SDR file you have permission to encode. Replace `input.mov` with its path.

```sh
python3 encoder/encode.py input.mov media/custom --tiles 32
npm ci --prefix server
npm run dev -- --media media/custom
```

Open [the local player](http://127.0.0.1:4174/). Use a browser with HEVC support in WebCodecs for video. The server sends only the selected tiles. Browser support and the number of simultaneous decoders depend on the device.

Choose a new output directory for every encode. The CLI stages the files next to the destination and moves the completed package into place only after validation. An existing output directory is left untouched.

## Try a short test without a video

```sh
python3 encoder/encode.py --smoke media/pattern --tiles 8
npm run dev -- --media media/pattern
```

Install the server dependencies once with `npm ci --prefix server`. Stop any running local example before starting another. The test encodes a single ten-picture moving pattern at all seven levels, measures its decoded luma error and repeats that group across the grid and timeline. This checks the media format and transport quickly. The repeated pattern is unsuitable for quality or throughput comparisons.

## Choose the input and grid

| Option | Behavior |
| --- | --- |
| `--start 12.5` | Start the ten-second segment at 12.5 seconds. The default is zero. |
| `--tiles 32` | Select 8, 32, 50 or 128 tiles. The default is 32. |
| `--jobs 3` | Encode one to seven levels concurrently. More jobs reduce source rereads and require more CPU and memory. |
| `--raw` | Read headerless 5120 × 2560, 20 fps, 8-bit I420 video directly. |

FFmpeg selects the first video track, samples at 20 fps and normalizes to a 5120 × 2560, 8-bit 4:2:0 panorama. Audio is omitted. Lower-resolution footage is upscaled. Stitching dual-fisheye images, rotating a source and HDR tone mapping are separate preparation steps. Supply the finished equirectangular view. A short read stops the job.

Encoding can take minutes even for ten seconds of source. Each batch rereads the same input, so keep the file unchanged until the job finishes. A final pass samples the source for guide measurements. Raw pictures stay in memory. Temporary encoded streams and the finished banks both require disk space during packaging. The included ski banks occupy about 48 MB and other content can differ substantially.

| Tiles | Grid | Tile edges in pixels at levels 0, 1, 2, 3–6 | Guide bytes |
| ---: | --- | --- | ---: |
| 8 | 4 × 2 | 256, 448, 640, 1280 | 8,964 |
| 32 | 8 × 4 | 128, 224, 320, 640 | 35,844 |
| 50 | 10 × 5 | 102, 180, 256, 512 | 56,004 |
| 128 | 16 × 8 | 64, 112, 160, 320 | 143,364 |

The seven level indices use fixed QPs **43, 41, 38, 31, 34, 37, 40**. The last four share the native edge. The player compares their actual prices and measured errors. A higher index can cost less. FFmpeg applies Lanczos scaling to the first three levels after splitting the panorama. Every tile starts each group with an IDR and parameter sets. The subsequent nine pictures remain in the same prediction chain. The x265 configuration uses the veryfast preset, no B pictures and zero lookahead.

The CLI prints the highest minimum payload across groups and the maximum cost of an all-level-0 fallback. The latter must fit the server's per-group media allowance. If it does not, try a higher budget or a smaller grid. The selector can allocate bytes only among the encoded choices. A fixed QP produces different sizes on different content.

## Package format

- `manifest.json` gives version 1, geometry, timing, per-level HEVC parameters and the byte length and SHA-256 of each bank and guide. `edge` is the visible square size. `codedEdge` includes codec padding. For example, the 50-tile grid's 102-pixel tile is coded at 104 pixels.
- `guide.bin` contains the [selector's prices and errors](../docs/selector.md). It starts with ASCII `PVB` and a byte of value 2. Each group, tile and level has a little-endian 32-bit price for all ten pictures. The price array is followed by four unsigned bytes per choice, one for each quadrant in row-major order.
- `banks/0.bin` through `banks/19.bin` each contain half a second of all renditions. A table of absolute little-endian 32-bit offsets precedes Annex B access units. For tile count T, the unit index is `(level * T + tile) * 10 + picture`. Two consecutive offsets delimit its bytes. The terminal offset equals file size. Tile 0 is upper left and tile indices advance across each row.

For each choice the encoder decodes all ten pictures. Bilinear luma samples lie at the centers of 8 × 8 patches in the native tile. The matching normalized coordinates sample a 5124 × 2562 Lanczos reference raster, consistent with the benchmark. Each quadrant stores its root mean squared error multiplied by 255/40, rounded to the nearest integer and clipped to 255. These estimates drive allocation. The [benchmark](../benchmarks/) scores separately projected viewports.

## Reuse prepared streams

For an existing set of seven elementary streams, use `--streams` to skip x265. This advanced input expects files `0.hevc` through `6.hevc` in QP order 43, 41, 38, 40, 37, 34, 31. Within each file, concatenate groups, then row-major tiles, then pictures. Include an access unit delimiter on every picture and the same in-band parameter sets at each group start within a level. The packager converts file order to selector level order.

```sh
python3 encoder/encode.py input.mov media/rebuilt --streams streams --tiles 32
python3 encoder/encode.py --streams streams --guide measured/guide.bin media/repacked
```

The first command remeasures the guide against the corresponding input. Use the same start time and normalization as the source of the streams. The second trusts precomputed distortion values and verifies the signature, dimensions and every price. Only use it when the guide belongs to those exact pictures.

## Verify the encoder

```sh
python3 -B encoder/test.py
```

The tests generate fresh HEVC packages at all four grid sizes and check them with the server's media loader and the player's manifest reader. They also check bilinear sampling, guide quantization, rejection of price mismatches and cleanup after truncated input. The tests use a temporary directory and do not modify the starter clip. Tested with Python 3.12, NumPy 2.3, FFmpeg 7.1 with libx265, and Node.js 24. Encoder builds can affect byte counts.

See [third-party notices](../THIRD_PARTY.md) for the ski footage credit and codec dependencies. FFmpeg and x265 are installed separately.
