# Stream HEVC tiles through a relay

The local example connects a browser to a publisher through two independent MoQ Lite 07 sessions. Both hops use QMux over WebSocket (TCP). The publisher paces a prerecorded ten-second HEVC loop. The player makes new decisions while you pan. Capture, continuous live encoding, native QUIC and WebTransport are outside this example.

## Local setup

Use Node.js 24 and npm. From the repository root, start both endpoints with the [included 32-tile package](../media/ski/manifest.json).

```sh
npm ci --prefix server
npm run dev
```

Open [the relay player](http://127.0.0.1:4174/). Choose **Play HEVC** for video or **Test transport** for encoded media without decoding. Drag across the map to turn. Switch among 1.5, 2 (default), 3, 5 and 10 Mb/s while playing. The active label changes when the new group is displayed. The terminal also prints a direct URL for the publisher on a dynamically assigned port. Open it to try the same clip without the second hop. Press Ctrl+C to stop both endpoints.

## Separate processes

To run the endpoints independently, stop `npm run dev` first. Run `npm run stream` in one terminal. When the publisher is listening, run `npm run relay` in another. The [publisher](http://127.0.0.1:4173/) and [relay](http://127.0.0.1:4174/) use fixed loopback ports by default.

## How the relay works

1. The browser fetches the manifest and quality guide over HTTP. It predicts viewport motion and selects one level per tile under the publisher’s allowance.
2. The relay accepts the viewer’s MoQ connection and opens a separate upstream connection. It forwards the viewer’s `pvwba/selection` broadcast to the publisher.
3. Every 500 ms the publisher validates the requested plan against the group prices. A late or missing choice can trigger a [fallback](../server/README.md#fallback).
4. The return broadcast `pvwba/v1` carries metadata, clock samples and a bundle of encoded pictures every 50 ms. The relay forwards the broadcast without decoding. The [player](../player/README.md) assembles tiles by source timestamp.
5. Closing one hop ends its paired session. Viewers can request different tile sequences for the same source timestamp. Each adds upstream bandwidth and publisher work.

## Another clip or tile count

Install the [encoder prerequisites](../encoder/README.md#quick-start) and choose a 2:1 equirectangular clip at least ten seconds long. Use a new output directory.

```sh
python3 encoder/encode.py input.mov media/custom --tiles 32
npm run dev -- --media media/custom
```

For separate processes with custom ports, run these commands in different terminals after encoding.

```sh
npm run stream -- --media media/custom --port 4180
```

```sh
npm run relay -- --upstream http://127.0.0.1:4180 --media media/custom --port 4181
```

Open [the custom stream](http://127.0.0.1:4181/). The publisher needs the complete output directory. The relay needs the matching `manifest.json` and `guide.bin`. It checks the upstream manifest at startup. Restart both endpoints after changing media or player code.

## Verification

```sh
npm test
npm run test:stream
```

The integration tests bind temporary loopback ports and send different plans from two clients. For each client they compare the received group with the source bank down to the rendition index and access-unit bytes. They also exercise missed selections and recovery. Browser support, decoder capacity, battery use and display timing require separate device tests.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Another process occupies the port | Stop the other listener or use `npm run dev -- --port 4181`. |
| The relay rejects the manifest | Point both processes at the same completed package and restart them. |
| The chosen profile is too small | Raise the budget or clear the 18% reserve. Every group must fit the all-level-0 fallback. |
| Transport works but video fails | Check HEVC support in WebCodecs and try an eight-tile package to reduce simultaneous decoder use. |
