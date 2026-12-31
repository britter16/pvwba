import assert from 'node:assert/strict'
import test from 'node:test'
import { geometry } from '../../js/selector.mjs'
import { startServer } from '../index.mjs'
import { price, profile, profiles } from '../media.mjs'
import { decodeSelection } from '../publisher.mjs'
import { relayTo } from '../relay.mjs'
import { loadSubscriber } from './subscriber.mjs'

const reserve = 0.18
const limits = new Map([
  [1.5, 64632],
  [2, 87625],
  [3, 132847],
  [5, 222940],
  [10, 448440]
])

test('each advertised profile covers the panorama after reserve and framing', () => {
  const media = { manifest: { tiles: 32 }, minimum: 80000 }
  const options = (query) => profile(new URL('https://example.org/?reserve=0.18' + query), media)
  assert.deepEqual(options(''), { cap: 2, reserve, limit: 87625 })
  assert.deepEqual(options('&cap=10'), { cap: 10, reserve, limit: 448440 })
  assert.deepEqual([...profiles(media, reserve).keys()], [2, 3, 5, 10])
  assert.throws(() => options('&cap=1.5'), /too small/)
  assert.throws(() => options('&cap=7'), /Invalid media profile/)
  for (const bad of [-0.01, 0.26, NaN]) assert.throws(() => profiles(media, bad))
})

test('publisher rejects forged profiles and even one byte above the requested limit', () => {
  const prices = new Uint32Array(7 * 32)
  prices[1] = limits.get(1.5)
  prices[2] = prices[1] + 1
  const media = { manifest: { tiles: 32, groups: 1 }, prices: [prices], minimum: 0 }
  const allowed = profiles(media, reserve)
  function decode(tier, ...suffix) {
    const data = new Uint8Array(8 + 32 + suffix.length)
    new DataView(data.buffer).setFloat64(0, 42)
    data[8] = tier
    data.set(suffix, 40)
    return decodeSelection(data, 42, media, allowed, 2)
  }
  assert.equal(decode(2).profile.cap, 2)
  assert.equal(decode(1, 3).profile.cap, 1.5)
  assert.throws(() => decode(2, 3), /exceeds budget/)
  for (const code of [0, 1, 2, 5, 7, 8, 12, 255]) {
    assert.throws(() => decode(0, code), /Unsupported control budget/)
  }
  assert.throws(() => decode(0, 3, 20), /Invalid selection/)
  assert.throws(() => decode(7, 20), /Invalid selection/)
})

test(
  'one relayed MoQ connection switches actual HEVC bytes only at accepted keyframes',
  { timeout: 18000 },
  async (t) => {
    const connect = await loadSubscriber()
    const source = await startServer({ port: 0 })
    let connections = 0,
      peer,
      relay
    t.after(async () => {
      peer?.close()
      await relay?.close()
      await source.close()
    })
    relay = await startServer({
      port: 0,
      metadataOnly: true,
      handleSession: relayTo(source.url, () => connections++)
    })
    const { media } = source
    const { columns, tiles } = media.manifest
    const grid = geometry(columns)
    const choose = grid.allocator(grid.readGuide(media.guide))
    const history = Array.from({ length: 73 }, () => [45, -12])
    const plans = new Map()
    const done = Promise.withResolvers()
    // Request 1.5 while receiving 10. Miss the next three deadlines to
    // exercise both fallback states before permitting the lower budget.
    const expected = [2, 10, 10, 10, 10, 1.5, 3, 5, 2]
    const changes = new Map([
      [0, 10],
      [1, 1.5],
      [5, 3],
      [6, 5],
      [7, 2]
    ])
    let first, lastTick, bytes
    peer = await connect({
      url: new URL('/moq-live', relay.url),
      reserve,
      columns,
      onSelect({ group, g, cap, reserve: held, limit }) {
        const index = first === undefined ? 0 : group - first
        if (index >= expected.length) return null
        const late = index >= 2 && index <= 4
        assert.equal(cap, late ? 1.5 : expected[index])
        assert.equal(held, reserve)
        assert.equal(limit, limits.get(cap))
        if (late) return null
        const selection = choose(history, g, limit)
        plans.set(group, selection)
        return selection
      },
      onFrame(frame) {
        try {
          if (first === undefined) {
            if (!frame.key || frame.fallback) return
            first = frame.group
          }
          const index = frame.group - first
          const tick = frame.k % 10
          if (lastTick !== undefined) assert.equal(frame.k, lastTick + 1)
          lastTick = frame.k
          assert.equal(frame.group, Math.floor(frame.k / 10))
          assert.equal(frame.key, tick === 0)
          assert.equal(frame.cap, expected[index])
          assert.equal(frame.fallback, index >= 2 && index <= 4)
          assert.equal(frame.emergency, index === 4)
          if (!frame.fallback) assert.equal(frame.selected, plans.get(frame.group))
          if (frame.key) {
            bytes = 0
            // Send the lower-budget control only after this keyframe arrives.
            if (frame.fallback) assert.equal(peer.send(frame.group, media.floor), true)
          }
          if (tick === 1 && changes.has(index)) {
            const next = changes.get(index)
            assert.equal(peer.setBudget(next), next)
          }
          bytes += frame.payload.byteLength - 4 * tiles
          if (tick === 9) {
            assert.equal(bytes, price(frame.selected, media.prices[frame.group % 20]))
            assert.ok(bytes <= limits.get(frame.cap))
            if (index === 1)
              assert.ok(
                bytes > limits.get(5),
                '10 Mb/s delivered more bytes than the 5 Mb/s allowance'
              )
            if (index === expected.length - 1) done.resolve()
          }
        } catch (error) {
          done.reject(error)
        }
      },
      onError(error) {
        done.reject(Error(error.message))
      }
    })
    assert.equal(peer.catalog.cap, 2)
    assert.deepEqual(
      peer.catalog.profiles,
      Array.from(limits, ([cap, limit]) => ({ cap, reserve, limit }))
    )
    for (const bad of [0, 1, 4, 11, '5', NaN])
      assert.throws(() => peer.setBudget(bad), /Unsupported media profile/)
    await done.promise
    assert.equal(connections, 1)
    assert.equal(peer.stats().skipped, 0)
  }
)
