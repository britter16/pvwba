import assert from 'node:assert/strict'
import test from 'node:test'
import { startServer } from '../index.mjs'
import { relayTo } from '../relay.mjs'
import { loadSubscriber } from './subscriber.mjs'

test(
  'late controls through the relay preserve liveness without applying stale choices',
  { timeout: 22000 },
  async (t) => {
    const connect = await loadSubscriber()
    const source = await startServer({ port: 0 })
    t.after(source.close)
    const relay = await startServer({
      port: 0,
      metadataOnly: true,
      handleSession: relayTo(source.url)
    })
    t.after(relay.close)
    const { floor, manifest } = source.media
    const desired = '1' + floor.slice(1)
    const delayed = floor.slice(1) + '1'
    const done = Promise.withResolvers()
    let peer, first, resumedAt
    let lateCount = 0
    peer = await connect({
      url: new URL('/moq-live', relay.url),
      columns: manifest.columns,
      cap: 2,
      onSelect() {
        if (first === undefined || (lateCount >= 12 && !resumedAt)) return desired
        return null
      },
      onFrame(frame) {
        if (!frame.key || resumedAt) return
        try {
          if (first === undefined) {
            if (!frame.fallback) first = frame.group
            return
          }
          if (lateCount < 12) {
            // Delay each update until its own keyframe arrives, forcing six
            // seconds of missed deadlines without dropping the control stream.
            assert.ok(frame.fallback)
            if (frame.group >= first + 3) {
              assert.ok(frame.emergency)
              assert.equal(frame.selected, floor)
            }
            peer.send(frame.group, delayed)
            lateCount++
          } else if (!frame.fallback) {
            assert.equal(frame.selected, desired)
            resumedAt = Date.now()
            // Now send nothing. The publisher must still time out this viewer.
          }
        } catch (error) {
          done.reject(error)
        }
      },
      onError(error) {
        if (!resumedAt) {
          return done.reject(
            Error('Stream closed after ' + lateCount + ' late controls: ' + error.message)
          )
        }
        done.resolve(Date.now() - resumedAt)
      }
    })
    t.after(peer.close)
    const idle = await done.promise
    assert.equal(lateCount, 12)
    assert.ok(idle >= 4000 && idle < 7000, 'Expected a five-second idle timeout, got ' + idle)
  }
)
