import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startServer } from '../index.mjs'
import { checkSource, relayTo, upstreamURL } from '../relay.mjs'
import { loadSubscriber } from './subscriber.mjs'

test('only a fixed operator-supplied MoQ endpoint can be used upstream', () => {
  assert.equal(upstreamURL('http://localhost:4173').pathname, '/moq-live')
  for (const bad of [
    'file:///',
    'https://localhost/arbitrary',
    'https://localhost/?addr=other',
    'https://localhost/#route'
  ]) {
    assert.throws(() => upstreamURL(bad))
  }
})

test(
  'two subscribers receive their own HEVC selections over both MoQ hops',
  { timeout: 26000 },
  async (t) => {
    const connect = await loadSubscriber()
    const source = await startServer({ port: 0 })
    const hops = []
    const entry = await startServer({
      port: 0,
      metadataOnly: true,
      handleSession: relayTo(source.url, (event) => hops.push(event))
    })
    const peers = []
    const abort = new AbortController()
    t.after(async () => {
      abort.abort()
      for (const peer of peers) peer.close()
      await entry.close()
      await source.close()
    })
    await checkSource(source.url, source.media.manifest)
    await assert.rejects(
      checkSource(source.url, { ...source.media.manifest, tiles: 8 }),
      /does not match/
    )
    const tiles = 32
    async function subscribe(tile) {
      const choice = '0'.repeat(tile) + '1' + '0'.repeat(tiles - tile - 1)
      const requested = new Set()
      const seen = []
      const ready = Promise.withResolvers()
      const deadline = setTimeout(
        () => ready.reject(Error('No complete selected group reached the subscriber')),
        15000
      )
      const check = (f) => {
        if (f.fallback || !requested.has(f.group)) return
        assert.equal(f.selected, choice)
        if (seen.length === 0 && !f.key) return
        const data = Buffer.from(f.payload)
        const header = data.readUInt32LE(tile * 4)
        assert.equal(header >>> 24, 1)
        let start = 4 * tiles
        for (let i = 0; i < tile; i++) start += data.readUInt32LE(i * 4) & 0xffffff
        const file = new URL('../../media/ski/banks/' + (f.group % 20) + '.bin', import.meta.url)
        const bank = readFileSync(file)
        const pos = ((tiles + tile) * 10 + (f.k % 10)) * 4
        const expected = bank.subarray(bank.readUInt32LE(pos), bank.readUInt32LE(pos + 4))
        const packet = data.subarray(start, start + (header & 0xffffff))
        assert.ok(packet.equals(expected), 'tile bytes match the bundled HEVC source')
        seen.push(f.k)
        if (seen.length === 10) ready.resolve()
      }
      try {
        const peer = await connect({
          url: new URL('/moq-live', entry.url),
          columns: 8,
          cap: 2,
          reserve: 0,
          signal: abort.signal,
          onSelect({ group }) {
            requested.add(group)
            return choice
          },
          onError: (error) => ready.reject(error),
          onFrame(frame) {
            try {
              check(frame)
            } catch (error) {
              ready.reject(error)
            }
          }
        })
        peers.push(peer)
        await ready.promise
        assert.equal(seen[9] - seen[0], 9)
      } finally {
        clearTimeout(deadline)
      }
    }
    await Promise.all([subscribe(9), subscribe(15)])
    assert.equal(hops.length, 2)
    for (const pair of hops)
      assert.deepEqual(pair, { upstream: 'moq-lite-07', downstream: 'moq-lite-07' })
  }
)
