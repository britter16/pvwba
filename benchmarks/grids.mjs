import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { endianness } from 'node:os'
import assert from 'node:assert/strict'
import { geometry } from 'pvwba'
import { guideURL, allowance } from './budget.mjs'
// Each guide is associated with separately measured group contributions to
// viewport error. The evidence is in path, group, tile, then level order.
const local = (file) => readFileSync(new URL(file, import.meta.url))
assert.equal(endianness(), 'LE', 'Grid evidence requires a little-endian host')
const sum = (a) => a.reduce((x, y) => x + y, 0),
  mean = (a) => sum(a) / a.length
function read(file) {
  const b = local('data/' + file)
  return file.endsWith('.gz') ? gunzipSync(b) : b
}
function table(file) {
  const [h, ...rows] = read(file)
    .toString()
    .trim()
    .split(/\r?\n/)
    .map((x) => x.split(','))
  return rows.map((row) => Object.fromEntries(h.map((n, i) => [n, row[i]])))
}

function verify(file, rows) {
  const [keys, ...values] = local(file)
    .toString()
    .trim()
    .split(/\r?\n/)
    .map((r) => r.split(','))
  assert.equal(values.length, rows.length)
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(Object.keys(row), keys)
    for (const [j, key] of keys.entries()) {
      const value = row[key],
        expected = values[i][j]
      const label = [file, i + 2, key].join(' ')
      if (typeof value === 'number')
        assert(expected !== '' && Math.abs(value - Number(expected)) < 1e-8, label)
      else assert.equal(value, expected, label)
    }
  }
}
const allSummary = [],
  allPaths = []
const poses = new Map()
for (const r of table('poses.csv.gz')) {
  if (!poses.has(r.path)) poses.set(r.path, [])
  poses.get(r.path).push([+r.yaw, +r.pitch])
}
const paths = [...poses.keys()]
assert.equal(paths.length, 24)
function history(p, g) {
  const t = (20 * p + g) * 30 - 9
  const h = Array.from({ length: 73 }, (_, j) => {
    const i = t - j,
      block = Math.max(0, Math.floor((i - 12) / 600))
    return [...poses.get(paths[block])[Math.max(0, i - block * 600)]]
  })
  for (let i = 1; i < 73; i++) h[i][0] += 360 * Math.round((h[i - 1][0] - h[i][0]) / 360)
  return h
}
const low = table('grids/panoramas-1mbps.csv'),
  controls = table('panoramas.csv'),
  mse = table('panorama-mse.csv')
const choices = table('choices.csv.gz').filter((x) => x.case === 'strict')
const budgets = [1, 1.5, 2, 3]
const bases = budgets.map((cap) => {
  const variants =
    cap === 1
      ? low
          .filter((x) => x.path === 'all')
          .map((r) => ({
            id: '1-' + r.width + '-1000',
            bytes: +r.bytes + 25600,
            errors: paths.map(
              (path) => +low.find((x) => x.width === r.width && x.path === path).view_MSE
            )
          }))
      : controls
          .filter((x) => +x.cap === cap)
          .map((r) => ({
            id: r.id,
            bytes: +r.payload_B + 25600,
            errors: paths.map((path) => +mse.find((x) => x.id === r.id && x.path === path).view_mse)
          }))
  const base = variants.sort((a, b) => mean(a.errors) - mean(b.errors))[0]
  console.log(cap, 'Mb/s control', base.id, mean(base.errors).toFixed(4))
  return base
})
const delta = (t, p) => 100 * (1 - t / p)

for (const cols of [4, 8, 10, 16]) {
  const T = (cols * cols) / 2,
    A = T * 7
  const packed = readFileSync(guideURL(T))
  const raw = read('grids/' + cols + 'col-errors.f64.gz')
  assert.equal(raw.length, 480 * A * 8)
  const E = new Float64Array(raw.buffer, raw.byteOffset, 480 * A)
  const { allocator, readGuide, makeSolver } = geometry(cols)
  const guide = readGuide(packed),
    pick = allocator(guide),
    oracle = makeSolver()
  const { prices } = guide
  const ledger = table('grids/streams.csv').filter((r) => +r.columns === cols)
  assert.equal(ledger.length, 7)
  for (const [q, row] of ledger.entries()) {
    const actual = sum(
      prices.map((group) => sum(Array.from({ length: T }, (_, tile) => group[7 * tile + q])))
    )
    assert.equal(+row.level, q)
    assert.equal(+row.payload_B, actual)
  }
  // Charge picture framing, per-tile boundaries, requests and one guide per run.
  const overhead = 200 * (128 + 4 + 4 * T) + 20 * (128 + 8 + T) + packed.length + 128
  assert.equal(overhead, 29252 + 1940 * T)
  const floors = prices.map((group) =>
    sum(Array.from({ length: T }, (_, t) => Math.min(...group.slice(t * 7, t * 7 + 7))))
  )
  const detail = [],
    summary = []
  let matched = 0
  for (const [i, base] of bases.entries()) {
    const cap = budgets[i],
      limit = Math.floor((base.bytes - overhead) / 20),
      count = floors.filter((x) => x > limit).length
    assert.equal(limit, allowance(T, cap))
    const common = {
      tiles: T,
      columns: cols,
      rows: cols / 2,
      cap,
      control: base.id,
      control_Mbps: base.bytes * 8.4e-7,
      overhead_B: overhead,
      group_B: limit,
      peak_floor_B: Math.max(...floors),
      infeasible_groups: count
    }
    if (count) {
      console.log(T, cap, count, 'groups infeasible')
      summary.push({
        ...common,
        actual_Mbps: '',
        mse: '',
        gain_pct: '',
        wins: '',
        stress_gain_pct: '',
        ordinary_gain_pct: '',
        hindsight_gain_pct: ''
      })
      continue
    }
    const rows = []
    for (const [p, path] of paths.entries()) {
      let bytes = overhead,
        err = 0,
        bound = 0
      for (let g = 0; g < 20; g++) {
        const h = history(p, g),
          code = pick(h, g, limit),
          cell = E.subarray((p * 20 + g) * A, (p * 20 + g + 1) * A)
        assert.equal(code.length, T)
        // A lower error bound with access to future measured pixels. Only
        // the causal choice above is used in the reported primary score.
        const best = oracle(cell, prices[g], limit)
        const costOf = (selection) => sum([...selection].map((q, t) => prices[g][7 * t + +q]))
        const mseOf = (selection) => sum([...selection].map((q, t) => cell[7 * t + +q]))
        const payload = costOf(code),
          e = mseOf(code),
          min = mseOf(best)
        assert(payload <= limit && costOf(best) <= limit && min <= e + 1e-8)
        if (cols === 8 && cap > 1) {
          const expected = choices.find((x) => +x.cap === cap && x.path === path && +x.group === g)
          assert.equal(expected.selection, code)
          assert.equal(+expected.payload_B, payload)
          matched++
        }

        bytes += payload
        err += e / 20
        bound += min / 20
      }
      assert(bytes <= base.bytes)
      rows.push({
        tiles: T,
        cap,
        path,
        actual_Mbps: bytes * 8.4e-7,
        mse: err,
        control_mse: base.errors[p],
        gain_pct: delta(err, base.errors[p]),
        hindsight_mse: bound
      })
    }
    detail.push(...rows)
    const gain = (group, key = 'mse') =>
      delta(mean(group.map((r) => r[key])), mean(group.map((r) => r.control_mse)))
    const row = {
      ...common,
      actual_Mbps: mean(rows.map((r) => r.actual_Mbps)),
      mse: mean(rows.map((r) => r.mse)),
      gain_pct: gain(rows),
      wins: rows.filter((r) => r.gain_pct > 0).length,
      stress_gain_pct: gain(rows.filter((r) => r.path.startsWith('stress'))),
      ordinary_gain_pct: gain(rows.filter((r) => !r.path.startsWith('stress'))),
      hindsight_gain_pct: gain(rows, 'hindsight_mse')
    }
    summary.push(row)
    console.log(
      T,
      cap,
      'MSE gain',
      row.gain_pct.toFixed(3),
      'wins',
      row.wins,
      'stress',
      row.stress_gain_pct.toFixed(3),
      'hindsight',
      row.hindsight_gain_pct.toFixed(2)
    )
  }
  if (cols === 8) assert.equal(matched, 1440)

  allSummary.push(...summary)
  allPaths.push(...detail)
}
verify('grid-results.csv', allSummary)
verify('grid-paths.csv', allPaths)
console.log(
  'Matched',
  allSummary.length,
  'grid and rate pairs and',
  allPaths.length,
  'path scores.'
)
