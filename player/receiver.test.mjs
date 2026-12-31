import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createReceiver, splitPacket, supportedCodec, validateManifest } from './receiver.mjs'
import { Run } from './metrics.mjs'

const read = (path) => readFileSync(new URL('../media/ski/' + path, import.meta.url))
const fixture = JSON.parse(read('manifest.json'))

// Extract real media using the bank format, independently of the server's packer.
test('split the 32 tile IDRs from the supplied ski fixture and reject damaged descriptors', () => {
  const group = read('banks/0.bin')
  const chosen = '0123456'.repeat(5).slice(0, 32)
  const table = Buffer.alloc(128)
  const parts = Array.from(chosen, (tier, tile) => {
    const slot = (Number(tier) * 32 + tile) * 10 * 4
    const unit = group.subarray(group.readUInt32LE(slot), group.readUInt32LE(slot + 4))
    table.writeUInt32LE((Number(tier) << 24) + unit.length, tile * 4)
    return unit
  })
  const packet = Buffer.concat([Buffer.alloc(4), table, ...parts]).subarray(4)
  const ends = splitPacket(packet, chosen, 32)
  let offset = 128
  for (const [tile, end] of ends.entries()) {
    assert.deepEqual(packet.subarray(offset, end), parts[tile])
    offset = end
  }
  assert.throws(() => splitPacket(packet.subarray(0, -1), chosen, 32), /descriptor/)
  assert.throws(() => splitPacket(packet, '0'.repeat(32), 32), /descriptor/)
  packet[128 + 4] = 1
  assert.throws(() => splitPacket(packet, chosen, 32), /delimiter/)
})

test('reject mismatched dimensions before allocating surfaces', () => {
  assert.throws(() => validateManifest({ ...fixture, tiles: 128 }), /layout/)
  const malformed = structuredClone(fixture)
  malformed.levels[1].codedEdge = 4096
  assert.throws(() => validateManifest(malformed), /rendition/)
})

function install(t, name, value) {
  const before = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (before) Object.defineProperty(globalThis, name, before)
    else delete globalThis[name]
  })
}

test('an unsupported HEVC implementation never starts decoding', async (t) => {
  install(t, 'isSecureContext', true)
  install(t, 'EncodedVideoChunk', class {})
  install(t, 'VideoDecoder', { isConfigSupported: async () => ({ supported: false }) })
  await assert.rejects(supportedCodec(fixture.levels), /declined/)
})

function harness(t, columns, { delay = 0, hold = () => false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const tiles = columns ** 2 / 2
  const edge = 5120 / columns
  const levels = [
    Math.round(edge / 10) * 2,
    Math.round(0.175 * edge) * 2,
    edge / 2,
    edge,
    edge,
    edge,
    edge
  ].map((value) => ({ edge: value, codedEdge: Math.ceil(value / 8) * 8, level: 120 }))
  const manifest = { ...fixture, tiles, columns, rows: columns / 2, levels }
  const callbacks = [],
    frames = [],
    errors = [],
    drawn = [],
    held = [],
    decoders = [],
    drawAges = []
  install(t, 'document', {
    createElement() {
      const c = new EventTarget()
      c.cells = []
      c.getContext = () => ({
        canvas: c,
        drawImage(frame, x, y, w, h) {
          assert.equal(frame.tile, x / w + (columns * y) / h)
          assert.equal(w, 1280 / columns)
          assert.equal(h, w)
          c.cells[x / w + (columns * y) / h] = frame.timestamp
        }
      })
      return c
    }
  })
  install(
    t,
    'EncodedVideoChunk',
    class {
      constructor(fields) {
        Object.assign(this, fields)
      }
    }
  )
  install(
    t,
    'VideoDecoder',
    class {
      constructor({ output, error }) {
        this.output = output
        this.error = error
        this.index = decoders.length
        this.calls = []
        decoders.push(this)
      }
      configure(c) {
        this.w = c.codedWidth
      }
      close() {
        this.state = 'closed'
      }
      decode(chunk) {
        assert.notEqual(this.state, 'closed')
        const tile = chunk.data[6]
        // Replacement decoders are created on demand, in any tile order.
        this.tile ??= this.index < tiles ? this.index : tile
        assert.equal(tile, this.tile)
        const k = chunk.timestamp / 50000
        this.calls.push([k, chunk.type, this.w])
        const width = levels.find((l) => l.codedEdge === this.w).edge
        const frame = {
          tile,
          displayWidth: width,
          displayHeight: width,
          timestamp: chunk.timestamp,
          close() {
            assert.ok(!this.closed)
            this.closed = true
          }
        }
        frames.push(frame)
        const callback = () => this.output(frame)
        if (hold({ tile, k, decoder: this })) held.push(callback)
        else callbacks.push(callback)
      }
    }
  )
  const controller = new AbortController()
  const receiver = createReceiver({
    manifest,
    signal: controller.signal,
    width: 1280,
    delay,
    codec: 'hvc1',
    now: () => Date.now(),
    onError: (error) => errors.push(error),
    onFrame: (canvas, { k, due }) => {
      drawn.push([k, ...canvas.cells])
      drawAges.push(Date.now() - due)
    }
  })
  t.after(receiver.stop)
  function push(k, tier) {
    advance(k * 50)
    const buf = Buffer.alloc(tiles * 11)
    for (let tile = 0; tile < tiles; tile++) {
      buf.writeUInt32LE((tier << 24) + 7, tile * 4)
      buf.set([0, 0, 0, 1, 70, 1, tile], 4 * tiles + tile * 7)
    }
    receiver.push({
      k,
      due: k * 50,
      key: k % 10 === 0,
      selected: String(tier).repeat(tiles),
      payload: buf
    })
  }
  function deliver() {
    while (callbacks.length) callbacks.shift()()
  }
  function releaseHeld() {
    while (held.length) held.pop()()
  }
  // Tick in steps smaller than one frame so decode and playout deadlines run
  // in order even when the test advances through many seconds of playback.
  function advance(until) {
    assert.ok(until >= Date.now())
    while (Date.now() < until) {
      t.mock.timers.tick(Math.min(5, until - Date.now()))
      deliver()
    }
  }
  function play(start, end) {
    for (let k = start; k < end; k++) {
      push(k, Math.floor(k / 10) % 2)
      deliver()
    }
  }
  return {
    receiver,
    controller,
    push,
    deliver,
    frames,
    errors,
    drawn,
    callbacks,
    tiles,
    decoders,
    held,
    releaseHeld,
    advance,
    play,
    drawAges,
    levels
  }
}

for (const columns of [4, 8, 10, 16]) {
  test(
    'complete a ' + columns + '-column mosaic only after all outputs and recover at the next IDR',
    (t) => {
      const h = harness(t, columns)
      h.push(0, 0)
      h.callbacks.pop()()
      assert.equal(h.drawn.length, 0)
      h.deliver()
      h.push(2, 0)
      assert.equal(h.callbacks.length, 0)
      h.push(10, 1)
      h.deliver()
      assert.deepEqual(h.drawn, [
        [0, ...Array(h.tiles).fill(0)],
        [10, ...Array(h.tiles).fill(500000)]
      ])
      assert.equal(h.receiver.stats.resizes, h.tiles)
      h.push(11, 1)
      h.controller.abort()
      h.deliver()
      assert.equal(h.receiver.stats.closed, h.tiles)
      assert.ok(h.frames.every((f) => f.closed))
      assert.equal(h.drawn.length, 2)
      assert.deepEqual(h.errors, [])
    }
  )
}

function checkMosaics(h, n, skipped = []) {
  assert.deepEqual(h.errors, [])
  const ticks = Array.from({ length: n }, (_, k) => k).filter((k) => !skipped.includes(k))
  assert.deepEqual(
    h.drawn.map((row) => row[0]),
    ticks
  )
  for (const [k, ...cells] of h.drawn) {
    assert.deepEqual(cells, Array(h.tiles).fill(k * 50000), 'mixed timestamps at tick ' + k)
  }
  h.receiver.stop()
  assert.equal(h.receiver.stats.closed, h.decoders.length)
  assert.ok(h.decoders.every((d) => d.state === 'closed'))
  assert.ok(h.frames.every((f) => f.closed))
}

test('skip one missing tile output and discard its late callback after surface reuse', (t) => {
  const h = harness(t, 8, { delay: 235, hold: ({ tile, k }) => tile === 3 && k === 1 })
  h.play(0, 7)
  h.advance(330)
  assert.equal(h.held.length, 1)
  assert.equal(h.receiver.stats.incomplete, 1)
  const before = h.receiver.stats.outputs
  h.releaseHeld()
  assert.equal(h.receiver.stats.outputs, before)
  h.advance(550)
  assert.equal(h.receiver.stats.repairs, 0)
  assert.equal(h.receiver.stats.skipped, 1)
  assert.equal(h.decoders.length, h.tiles)
  checkMosaics(h, 7, [1])
})

test('repair only the stalled tile across an IDR resize and play 20 seconds at 235 ms', (t) => {
  const h = harness(t, 8, { delay: 235, hold: ({ decoder, k }) => decoder.index === 6 && k >= 8 })
  h.play(0, 15)
  assert.deepEqual(h.errors, [])
  const original = h.decoders[6]
  const replacement = h.decoders[h.tiles]
  assert.equal(original.state, 'closed')
  assert.equal(replacement.tile, 6)
  assert.equal(h.held.length, 3)
  // Both reference chains are replayed, starting with their own IDR.
  assert.deepEqual(
    replacement.calls.slice(0, 11),
    Array.from({ length: 11 }, (_, k) => [
      k,
      k % 10 === 0 ? 'key' : 'delta',
      h.levels[k === 10 ? 1 : 0].codedEdge
    ])
  )
  original.error(Error('late error after replacement'))
  h.releaseHeld()
  h.play(15, 400)
  h.advance(20235)
  assert.equal(h.receiver.stats.repairs, 1)
  assert.equal(h.decoders.length, h.tiles + 1)
  assert.equal(h.receiver.stats.outputs, 400 * h.tiles)
  assert.equal(h.receiver.stats.skipped, 0)
  for (const d of h.decoders) if (d.tile !== 6) assert.equal(d.calls.length, 400)
  assert.ok(h.drawAges.every((ms) => ms >= 235 && ms <= 350))
  checkMosaics(h, 400)
})

test('a permanent single-tile stall stops after two repairs and releases late frames', (t) => {
  const h = harness(t, 8, { delay: 235, hold: ({ tile }) => tile === 10 })
  h.play(0, 18)
  h.advance(1800)
  assert.equal(h.errors.length, 1)
  assert.match(h.errors[0].message, /HEVC tile 11 did not recover/)
  assert.equal(h.receiver.stats.repairs, 2)
  assert.deepEqual(
    h.decoders.slice(h.tiles).map((d) => d.tile),
    [10, 10]
  )
  assert.equal(h.receiver.stats.closed, h.tiles + 2)
  assert.equal(h.drawn.length, 0)
  h.releaseHeld()
  assert.ok(h.frames.every((f) => f.closed))
  assert.equal(h.errors.length, 1)
})

test('a decoder error recovers its tile from the last keyframe without restarting playback', (t) => {
  const h = harness(t, 8, { delay: 235, hold: ({ decoder, k }) => decoder.index === 7 && k === 4 })
  h.play(0, 7)
  h.advance(325)
  assert.equal(h.held.length, 1)
  const failed = h.decoders[7]
  failed.state = 'closed'
  failed.error(Error('decoder failed'))
  h.play(7, 12)
  h.advance(820)
  h.releaseHeld()
  assert.equal(h.receiver.stats.repairs, 1)
  assert.equal(h.decoders.length, h.tiles + 1)
  const replacement = h.decoders[h.tiles]
  assert.equal(replacement.tile, 7)
  assert.deepEqual(replacement.calls[0], [0, 'key', h.levels[0].codedEdge])
  assert.equal(h.receiver.stats.skipped, 0)
  checkMosaics(h, 12)
})

test('reject a mid-group resolution switch and close every decoder', (t) => {
  const h = harness(t, 8)
  h.push(0, 0)
  h.push(1, 2)
  h.deliver()
  assert.match(h.errors[0].message, /between keyframes/)
  assert.equal(h.receiver.stats.closed, 32)
  assert.ok(h.frames.every((f) => f.closed))
})

test('exclude descriptors from media rate and include holes in the 350 ms denominator', () => {
  const run = new Run({ tiles: 8, delay: 235 }, 0)
  const clock = { clockReliable: true, uncertaintyMs: 10 }
  for (const k of [0, 2]) {
    const frame = {
      k,
      key: k === 0,
      due: k * 50,
      payload: new Uint8Array(32 + 12500),
      transportStats: clock
    }
    run.packet(frame, frame.due + 20)
    run.draw(frame, frame.due + (k === 0 ? 235 : 345))
  }
  const result = run.snapshot(445)
  assert.equal(result.missing, 1)
  assert.equal(result.confirmed, 1)
  assert.equal(result.measuredTicks, 5)
  assert.equal(result.mediaMbps, (25_000 * 8 * 20) / 3 / 1e6)
})
