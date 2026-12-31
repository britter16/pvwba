import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { History, allocator, geometry, makeSolver, readGuide, fov, project } from 'pvwba'

const bytes = readFileSync(new URL(import.meta.resolve('pvwba/guide.bin')))
const guide = readGuide(bytes)

test('guide shape, signature and nonzero prices are mandatory', () => {
  assert.equal(guide.prices.length, 20)
  assert.equal(guide.error[0].length, 32 * 7 * 4)
  for (const offset of [0, 3, 4]) {
    const copy = Buffer.from(bytes)
    copy.fill(0, offset, offset === 4 ? 8 : offset + 1)
    assert.throws(() => readGuide(copy))
  }
  assert.throws(() => readGuide(bytes.subarray(1)))
  assert.throws(() => allocator({ ...guide, side: 1 }))
  assert.throws(() => allocator({ ...guide, error: guide.error.slice(1) }))
})

test('a turn over the seam takes the short route and interpolates in time', () => {
  const h = new History()
  assert.throws(() => h.at(0))
  assert.throws(() => h.add(0, NaN, 0), RangeError)
  assert.throws(() => h.at(Infinity), RangeError)
  h.add(0, 179, 0)
  h.add(100, -179, 10)
  h.add(80, 120, -20)
  assert.deepEqual(h.at(100)[3], [180, 5])
  assert.deepEqual(h.at(100)[72], [179, 0])
})

test('the rectilinear lens preserves aspect, poles and unwrapped longitude', () => {
  for (const aspect of [390 / 344, 16 / 9, 3]) {
    const extent = fov(aspect)
    assert.ok(Math.abs(extent[0] / extent[1] - aspect) < 1e-12)
    assert.deepEqual(project(0, 0, 0, 0, extent), [0.5, 0.5])
    assert.deepEqual(project(0, 0, 180, 0, extent), [1, 0.5])
    assert.equal(project(0, 0, 0, 90, extent)[1], 0)
    assert.equal(project(0, 0, 0, -90, extent)[1], 1)
    assert.ok(project(1, 0, 180, 0, extent)[0] > 1)
    assert.ok(project(-1, 0, -180, 0, extent)[0] < 0)
    assert.ok(project(0, 1, 0, 0, extent)[1] < 0.5)
  }
})

test('predictions honor the byte ceiling across cap, reserve, heading and pitch', () => {
  const select = allocator(guide)
  const history = new History()
  for (let group = 0; group < 20; group++) {
    history.add(group * 500, 179 + group * 12, group % 2 ? -80 : 60)
    const poses = history.at(group * 500)
    for (const cap of [77206, 105876, 158920]) {
      for (const reserve of [0, 0.18]) {
        const limit = Math.floor(cap * (1 - reserve))
        const plan = select(poses, group, limit, group % 2 ? 0.9 : 2)
        assert.match(plan, /^[0-6]{32}$/)
        const bytes = [...plan].reduce(
          (sum, level, tile) => sum + guide.prices[group][tile * 7 + Number(level)],
          0
        )
        assert.ok(bytes <= limit)
      }
    }
  }
})

test('reject invalid group, history, FOV, aspect and infeasible allocations', () => {
  const select = allocator(guide)
  const poses = Array.from({ length: 73 }, () => [0, 0])
  for (const args of [
    [[], 0, 100000],
    [poses, 20, 100000],
    [poses, 0, 0],
    [poses, 0, -1],
    [poses, 0, 100000, 1, 180],
    [poses, 0, 100000, 0]
  ]) {
    assert.throws(() => select(...args))
  }
})

test('custom solver rejects malformed prices and losses before building a frontier', () => {
  const solve = geometry(4).makeSolver()
  const prices = Array(8 * 7).fill(2)
  const losses = Array(8 * 7).fill(0)
  assert.throws(() => solve(losses.slice(1), prices, 16), RangeError)
  assert.throws(() => solve(losses, prices, NaN), RangeError)
  for (const invalid of [NaN, Infinity, undefined]) {
    assert.throws(() => solve(losses.with(0, invalid), prices, 16), RangeError)
  }
  for (const invalid of [NaN, 2.5, -1, undefined]) {
    assert.throws(() => solve(losses, prices.with(0, invalid), 16), RangeError)
  }
  assert.equal(solve(losses, prices, 16), '00000000')
})

test('Pareto frontier matches exhaustive search on a constrained three-tile problem', () => {
  // The other 29 tiles have seven identical versions. This also exercises ties.
  const costs = Array(224).fill(1),
    loss = Array(224).fill(0)
  for (let i = 0; i < 21; i++) {
    costs[i] = 1 + ((i * 7 + 5) % 12)
    loss[i] = ((i * 3 + 4) % 13) ** 2
  }
  const solve = makeSolver()
  for (let bytes = 38; bytes <= 62; bytes++) {
    let optimum = Infinity
    for (let a = 0; a < 7; a++)
      for (let b = 7; b < 14; b++)
        for (let c = 14; c < 21; c++) {
          if (costs[a] + costs[b] + costs[c] + 29 <= bytes)
            optimum = Math.min(optimum, loss[a] + loss[b] + loss[c])
        }
    if (!Number.isFinite(optimum)) {
      assert.throws(() => solve(loss, costs, bytes))
      continue
    }
    const plan = solve(loss, costs, bytes)
    assert.equal(plan.slice(3), '0'.repeat(29))
    assert.equal(
      [...plan].reduce((total, q, i) => total + loss[i * 7 + Number(q)], 0),
      optimum
    )
  }
})

test('grid width is explicit and guides cannot be interchanged', () => {
  for (const columns of [0, 6, 9, 12, 8.5, null]) assert.throws(() => geometry(columns))
  for (const columns of [4, 10, 16]) {
    const grid = geometry(columns)
    assert.throws(() => grid.readGuide(bytes))
    assert.throws(() => grid.allocator(guide))
  }
})

test('every supported grid selects one tier per tile and respects the exact floor', () => {
  const poses = Array.from({ length: 73 }, () => [179, -5])
  for (const cols of [4, 8, 10, 16]) {
    const grid = geometry(cols)
    const count = (cols * cols) / 2
    const entries = 20 * count * 7
    const source = Buffer.alloc(4 + 8 * entries)
    source.write('PVB')
    source[3] = 2
    for (let i = 0; i < entries; i++) {
      const cost = 100 + (i % 7)
      source.writeUInt32LE(cost, 4 + 4 * i)
      source.fill(210 - 20 * (i % 7), 4 + 4 * entries + 4 * i, 8 + 4 * entries + 4 * i)
    }
    const pick = grid.allocator(grid.readGuide(source))
    assert.equal(pick(poses, 0, 100 * count), '0'.repeat(count))
    assert.throws(() => pick(poses, 1, 100 * count - 1))
    const plan = pick(poses, 19, 100 * count + 2)
    assert.equal(plan.length, count)
    assert.equal(
      [...plan].reduce((acc, level) => acc + Number(level), 0),
      2
    )
  }
})
