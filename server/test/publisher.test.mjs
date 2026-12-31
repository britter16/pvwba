import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import WebSocket from 'ws'
import { startServer } from '../index.mjs'
import { loadMedia, price, profile } from '../media.mjs'
import { geometry } from '../../js/selector.mjs'
import { loadSubscriber } from './subscriber.mjs'

// The publisher shares immutable recording banks across independent clients.
// Load the full fixture once to keep this suite usable on low-memory hosts.
let service
test.before(async () => {
  service = await startServer({ port: 0 })
})
test.after(() => service?.close())

test('player, guide and manifest are public on the local origin, banks are private', async () => {
  const get = (path) => fetch(new URL(path, service.url))
  for (const path of ['/', '/style.css', '/app.js']) {
    const response = await get(path)
    assert.equal(response.status, 200, path)
    if (path === '/app.js') assert.match(response.headers.get('content-type'), /javascript/)
    assert.ok((await response.text()).length > 0)
  }
  const still = await get('/map.jpg')
  assert.equal(still.status, 200)
  assert.equal(still.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual([...new Uint8Array(await still.arrayBuffer()).slice(0, 2)], [255, 216])
  assert.deepEqual(await (await get('/media/manifest.json')).json(), service.media.manifest)
  const guide = await (await get('/media/guide.bin')).arrayBuffer()
  assert.ok(service.media.guide.equals(Buffer.from(guide)))
  for (const path of ['/media/banks/0.bin', '/banks/0.bin', '/index.mjs', '/package.json']) {
    assert.equal((await get(path)).status, 404, path)
  }
  assert.equal((await get('/moq-live')).status, 426)
})

test('websocket upgrade enforces origin, MoQ negotiation and playback profile', async () => {
  const options = (url) => profile(new URL(url, service.url), service.media)
  assert.equal(options('/?cap=2&reserve=0.18').limit, 87625)
  assert.equal(options('/?cap=5').limit, 272440)
  for (const [path, origin, protocol, expected] of [
    ['/moq-live', 'https://other.invalid', 'qmux-02.moq-lite-07', 403],
    ['/moq-live', service.url.origin, 'unrelated', 400],
    ['/moq-live?cap=1', service.url.origin, 'qmux-02.moq-lite-07', 400],
    ['/moq-live?reserve=0.35', service.url.origin, 'qmux-02.moq-lite-07', 400]
  ]) {
    const socket = new WebSocket(new URL(path, service.url), protocol, {
      origin,
      handshakeTimeout: 3000
    })
    const [, response] = await once(socket, 'unexpected-response')
    response.resume()
    assert.equal(response.statusCode, expected)
  }
})

// Compare every AU directly with the file index, independent of the publisher's
// accessor. The first four status bytes have already been parsed by the player.
function verifyFrame(frame, bank, selection) {
  const bytes = Buffer.from(frame.payload)
  let cursor = 4 * selection.length
  for (let tile = 0; tile < selection.length; tile++) {
    const level = Number(selection[tile])
    const descriptor = bytes.readUInt32LE(4 * tile)
    const length = descriptor & 0xffffff
    assert.equal(descriptor >>> 24, level)
    const offset = ((level * selection.length + tile) * 10 + (frame.k % 10)) * 4
    const start = bank.readUInt32LE(offset)
    const end = bank.readUInt32LE(offset + 4)
    assert.equal(length, end - start)
    assert.ok(bank.subarray(start, end).equals(bytes.subarray(cursor, cursor + length)))
    cursor += length
  }
  assert.equal(cursor, bytes.length)
}

test(
  'actual MoQ subscriber receives all tiles, survives three missing choices and resumes',
  {
    timeout: 20000
  },
  async (t) => {
    const connect = await loadSubscriber()
    const { media } = service
    const { columns, tiles } = media.manifest
    const choose = geometry(columns).allocator(geometry(columns).readGuide(media.guide))
    const history = Array.from({ length: 73 }, () => [45, -12])
    const done = Promise.withResolvers()
    const timeout = setTimeout(
      () => done.reject(new Error('Timed out waiting for five groups')),
      12000
    )
    const abort = new AbortController()
    let session, first, bank, lastTick
    const plans = new Map()
    const states = []
    t.after(() => {
      clearTimeout(timeout)
      abort.abort()
      session?.close()
    })
    session = await connect({
      url: new URL('/moq-live', service.url),
      columns,
      cap: 2,
      reserve: 0,
      signal: abort.signal,
      onSelect({ group, g, limit }) {
        if (first !== undefined && group > first && group <= first + 3) return null
        const selected = choose(history, g, limit)
        plans.set(group, selected)
        return selected
      },
      onError: done.reject,
      onFrame(frame) {
        try {
          if (first === undefined) {
            if (frame.fallback || !frame.key) return
            first = frame.group
          }
          if (lastTick !== undefined) assert.equal(frame.k, lastTick + 1)
          lastTick = frame.k
          const g = frame.group % 20
          assert.equal(frame.group, Math.floor(frame.k / 10))
          assert.equal(frame.key, frame.k % 10 === 0)
          assert.ok(Number.isFinite(frame.due))
          assert.equal(frame.selected.length, tiles)
          assert.equal(frame.fallback, frame.lead === 0)
          assert.ok(price(frame.selected, media.prices[g]) <= session.catalog.limit)
          if (!frame.fallback) assert.equal(frame.selected, plans.get(frame.group))
          if (frame.emergency) assert.equal(frame.selected, media.floor)
          if (frame.key) {
            states.push(frame.emergency ? 'floor' : frame.fallback ? 'fallback' : 'chosen')
            bank = readFileSync(new URL('../../media/ski/banks/' + g + '.bin', import.meta.url))
          }
          verifyFrame(frame, bank, frame.selected)
          if (frame.k === first * 10 + 49) done.resolve()
        } catch (error) {
          done.reject(error)
        }
      }
    })
    await done.promise
    assert.equal(session.catalog.limit, 107422)
    assert.deepEqual(states, ['chosen', 'fallback', 'fallback', 'floor', 'chosen'])
  }
)

test('metadata-only mode checks the guide without requiring any bank files', async (t) => {
  const fixture = mkdtempSync(fileURLToPath(new URL('.metadata-', import.meta.url)))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  for (const name of ['manifest.json', 'guide.bin']) {
    copyFileSync(new URL('../../media/ski/' + name, import.meta.url), join(fixture, name))
  }
  const options = { metadataOnly: true, mediaDir: fixture, port: 0 }
  await assert.rejects(startServer(options), /requires local banks/)
  const relay = await startServer({ ...options, handleSession: async () => {} })
  t.after(relay.close)
  assert.equal(relay.media.banks.length, 0)
  assert.equal(relay.media.minimum, 28405)
  const bytes = Buffer.from(relay.media.guide)
  bytes[bytes.length - 1] ^= 1
  writeFileSync(join(fixture, 'guide.bin'), bytes)
  assert.throws(() => loadMedia(fixture, { metadataOnly: true }), /Checksum mismatch/)
})
