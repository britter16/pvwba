# PVWBA publisher and relay

The [publisher](publisher.mjs) sends the selected HEVC pictures at 20 fps. The [relay](relay.mjs) connects each viewer to a separate upstream session. Both use MoQ Lite 07 over QMux on WebSocket (TCP).

## Run locally

From the repository root with Node.js 24 and npm, start both endpoints on loopback.

```sh
npm ci --prefix server
npm run dev
```

Open [the relay player](http://127.0.0.1:4174/). The terminal prints the direct publisher URL as well. The server bundles the [browser client](../player/README.md) in memory on first request. Restart after changing the player or media.

| Command | Default behavior |
| --- | --- |
| `npm run dev` | Start both endpoints with the relay on port 4174 and the publisher on a free port |
| `npm run stream` | Start the publisher alone on port 4173 |
| `npm run relay` | Start the relay on port 4174 with upstream `http://127.0.0.1:4173` |
| `npm run test:stream` | Check media bytes, missed controls, fallback and independent clients on temporary ports |

Pass `-- --media media/custom` to use an [encoded package](../encoder/README.md). The publisher verifies the manifest, guide, bank checksums, access-unit boundaries and group prices before accepting viewers. It keeps the banks in memory, about 48 MB for the included recording. The relay checks that its metadata matches the publisher. See the [streaming guide](../docs/streaming.md) for two-process commands and troubleshooting.

## Wire format

The browser reads `/media/manifest.json` and `/media/guide.bin` over HTTP and opens a MoQ session at `/moq-live`. Each viewer has an independent timeline of controls. A viewer’s requested levels can reveal viewing direction.

| Broadcast | Track | Contents |
| --- | --- | --- |
| `pvwba/v1` | `pvwba.json` | Profile, geometry, timing and level metadata |
| `pvwba/v1` | `clock-N` | Single-use publisher timestamps for estimating the session clock offset |
| `pvwba/selection` | `cellsN` | Viewer activation and choices, where N is the tile count |
| `pvwba/v1` | `base` | One bundle of HEVC access units per source tick |

A single byte of value 1 arms the first keyframe. Each subsequent control contains a big-endian float64 group number followed by one byte per tile, each from 0 to 6. A timely choice arrives within the final 250 ms before its group starts. The publisher checks the full group price against the requested profile limit.

Every ten-picture group starts with independently decodable tile pictures. Each picture bundle has a four-byte prefix containing a status byte, a one-byte control lead in milliseconds and a little-endian 16-bit publisher lateness in milliseconds. Each tile descriptor has a little-endian 24-bit access-unit length and an 8-bit level index. Annex B HEVC access units follow in row-major order.

## Changing the budget

The starting profile defaults to 2 Mb/s. The catalog lists valid profiles for the selected reserve and media. Call `session.setBudget(5)` on the subscriber returned by `connectPVWBA`. The next selection uses the corresponding group limit. The publisher changes the budget only when it accepts the control for a new group. A missed deadline keeps the previous profile active. Every frame exposes the applied value as `packet.cap`.

A trailing control byte optionally carries twice the requested Mb/s. Omitting it selects the starting profile. In the media prefix, the low two bits of byte zero carry the status. The upper six bits encode twice the applied Mb/s, with zero denoting the initial profile. No reconnection or extra decoder is required.

## Fallback

| Status | Publisher action |
| ---: | --- |
| 0 | Use the viewer’s accepted choice for this group. |
| 1 | After one or two misses, recompute an affordable plan using priorities from the last accepted choice and the current group’s prices. |
| 2 | Without a prior choice or after three consecutive misses, use level 0 for every tile. |

A timely update restores normal selection at the next group boundary. The publisher rejects a profile if any all-level-0 group exceeds its allowance.

## Timing and budget limits

The 1.5, 2, 3, 5 and 10 Mb/s profiles set a fixed payload ceiling per half second. The publisher applies the optional reserve before deducting a framing allowance. With 32 tiles and no reserve, the 2 Mb/s profile allows 107,422 video bytes per group. The [strict quality benchmark](../benchmarks/README.md#delivery-accounting) uses 105,876 bytes because it also budgets for a fresh guide and selection messages and uses a different reference encode. Neither profile estimates link speed.

The example uses plain loopback HTTP and checks browser origins. It has no user authentication. Sessions end after two minutes, after twelve seconds without an initial control or after five seconds without valid control progress. A publisher running over a second behind ends the session to bound its backlog.
