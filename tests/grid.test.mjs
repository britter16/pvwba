import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { geometry } from 'pvwba'
import { allowance, grids, guideURL } from '../benchmarks/budget.mjs'

test('strict accounting reserves room for the guide, requests and frame boundaries', () => {
  assert.equal(allowance(32, 2), 105876)
  assert.equal(allowance(32, 1.5), 77206)
  assert.equal(allowance(32, 3), 158920)
  assert.equal(allowance(32, 1), 54017)
  assert.throws(() => guideURL(6), RangeError)
  assert.throws(() => allowance(6, 2))
  assert.throws(() => allowance(32, 5))
})

test('each grid loads the correct guide, and underfunded groups fail explicitly', () => {
  const poses = Array.from({ length: 73 }, () => [179, -20])
  for (const [count, cols] of grids) {
    const api = geometry(cols)
    const bytes = readFileSync(guideURL(count))
    const guide = api.readGuide(bytes),
      select = api.allocator(guide)
    const group = 7
    const floor = Array.from({ length: count }, (_, t) =>
      Math.min(...guide.prices[group].slice(7 * t, 7 * (t + 1)))
    ).reduce((a, b) => a + b)
    for (const rate of [1, 1.5, 2, 3]) {
      for (const reserve of [true, false]) {
        const limit = allowance(count, rate, reserve)
        if (limit < floor) {
          assert.throws(() => select(poses, group, limit), /Insufficient/)
          continue
        }
        const code = select(poses, group, limit)
        assert.equal(code.length, count)
        const cost = [...code].reduce(
          (n, tier, t) => n + guide.prices[group][t * 7 + Number(tier)],
          0
        )
        assert(cost <= limit)
      }
    }
  }
})
