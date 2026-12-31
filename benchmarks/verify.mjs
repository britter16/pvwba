// Recompute from measurements without a media decoder, a server or npm packages.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    replay: { type: 'boolean' }
  }
})
const read = (file) => readFileSync(resolve(import.meta.dirname, file))
const data = (name) => read('data/' + name)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
for (const line of read('SHA256SUMS').toString().trim().split(/\r?\n/)) {
  const [hash, file] = line.split(/\s+/)
  assert.equal(sha(read(file)), hash, file)
}

// These ledgers use simple numeric fields and labels with no quoting or commas.
function parse(bytes) {
  const [head, ...lines] = bytes.toString().trim().split(/\r?\n/)
  const fields = head.split(',')
  return lines.map((line) => {
    const row = line.split(',')
    assert.equal(row.length, fields.length, line)
    return Object.fromEntries(fields.map((f, i) => [f, row[i]]))
  })
}
const table = (file) => parse(file.endsWith('.gz') ? gunzipSync(data(file)) : data(file))
const sum = (xs) => xs.reduce((a, b) => a + b, 0)
const mean = (xs) => sum(xs) / xs.length
const db = (ref, test) => 10 * Math.log10(ref / test)
const reduction = (ref, test) => 100 * (1 - test / ref)
const media = (bytes) => (bytes * 8) / 10 / 1e6
const wire = (bytes) => media(bytes) * 1.05
function close(x, y, tol, where) {
  assert.ok(
    Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= tol,
    where + ' ' + x + ' vs ' + y
  )
}
const caps = [1.5, 2, 3]
const modes = ['strict', 'browser', 'reserve']
const levels = ['128q43', '224q41', '320q38', '640q31', '640q34', '640q37', '640q40']
const guide = readFileSync(new URL(import.meta.resolve('pvwba/guide.bin')))
const guideBytes = 4 + 20 * 32 * 7 * (4 + 2 * 2)
assert.equal(guide.length, guideBytes)
assert.equal(guide.toString('ascii', 0, 3), 'PVB')
assert.equal(guide[3], 2)
assert.equal(
  sha(guide.subarray(3)),
  '2b7f0de389f0d2141c628ea218139e074e4c1de5ad155d3be4e3d429ccd11e88'
)
const price = (g, t, q) => guide.readUInt32LE(4 + 4 * ((g * 32 + t) * 7 + q))
const extras = 200 * (128 + 128 + 4) + 20 * (40 + 128) + guideBytes + 128
assert.equal(extras, 91332)
function bill(g, plan) {
  assert.match(plan, /^[0-6]{32}$/)
  return sum([...plan].map((q, t) => price(g, t, +q)))
}

const poses = new Map()
for (const r of table('poses.csv.gz')) {
  if (!poses.has(r.path)) poses.set(r.path, [])
  const series = poses.get(r.path)
  assert.equal(+r.i, series.length)
  close(+r.ms, (+r.i * 1000) / 60, 1e-8, r.path)
  assert.ok(Number.isFinite(+r.yaw) && Number.isFinite(+r.pitch))
  series.push([+r.yaw, +r.pitch])
}
const paths = [...poses.keys()]
assert.equal(paths.length, 24)
for (const series of poses.values()) assert.equal(series.length, 631)
const stress = paths.filter((p) => p.startsWith('stress'))
assert.equal(stress.length, 4)

let pick
if (values.replay) {
  const mod = await import('pvwba')
  pick = mod.allocator(mod.readGuide(guide))
}
function history(p, g) {
  // The recorded schedule is continuous across paths. Preserve the prior tail.
  const t = (20 * p + g) * 30 - 9
  const h = Array.from({ length: 73 }, (_, j) => {
    const i = t - j,
      block = Math.max(0, Math.floor((i - 12) / 600))
    return [...poses.get(paths[block])[Math.max(0, i - block * 600)]]
  })
  for (let i = 1; i < 73; i++) h[i][0] += 360 * Math.round((h[i - 1][0] - h[i][0]) / 360)
  return h
}

const tests = table('panoramas.csv')
const raw = table('panorama-mse.csv')
assert.equal(tests.length, 15)
assert.equal(raw.length, 15 * 24)
for (const r of tests) {
  const group = raw.filter((x) => x.id === r.id)
  assert.deepEqual(
    group.map((x) => x.path),
    paths
  )
  r.error = group.map((x) => +x.view_mse)
  assert.ok(r.error.every((m) => Number.isFinite(m) && m > 0))
  r.pooled = mean(r.error)
  r.cost = +r.payload_B + 200 * 128
  assert.equal(r.id, [r.cap, r.width, r.idr_ms].join('-'))
}

const cellErrors = new Map()
for (const r of table('cells.csv.gz')) {
  const key = [r.path, r.group, r.cell].join('/')
  assert.ok(
    !cellErrors.has(key) &&
      poses.has(r.path) &&
      +r.group >= 0 &&
      +r.group < 20 &&
      +r.cell >= 0 &&
      +r.cell < 32
  )
  const errors = levels.map((l) => +r[l])
  assert.ok(errors.every((m) => Number.isFinite(m) && m >= 0))
  cellErrors.set(key, errors)
}
const selections = table('choices.csv.gz')
assert.equal(selections.length, 4320)
const results = new Map()
for (const cap of caps) {
  const options = tests.filter((r) => +r.cap === cap).sort((a, b) => a.pooled - b.pooled)
  assert.deepEqual(options.map((o) => o.width + '-' + o.idr_ms).sort(), [
    '1920-1000',
    '1920-500',
    '2560-1000',
    '2560-500',
    '3200-500'
  ])
  const best = options[0]
  const base = options.find((r) => r.width === '3200')
  console.log('Nominal', cap, 'Mb/s. Panorama means, lowest first')
  console.log(
    options
      .map((r) => r.width + ' × ' + r.width / 2 + ' / ' + r.idr_ms + ' ms = ' + r.pooled.toFixed(6))
      .join(' | ')
  )
  for (const mode of modes) {
    const limit =
      mode === 'strict'
        ? Math.floor((best.cost - extras) / 20)
        : Math.floor((base.cost / 20) * (mode === 'reserve' ? 1 - 0.18 : 1)) - 2560
    const subset = selections.filter((r) => r.case === mode && +r.cap === cap)
    assert.equal(subset.length, 480)
    const error = paths.map(() => 0),
      payload = paths.map(() => 0)
    for (const [i, row] of subset.entries()) {
      const p = Math.floor(i / 20),
        g = i % 20,
        name = paths[p]
      assert.equal(row.path, name)
      assert.equal(+row.group, g)
      assert.equal(+row.limit_B, limit)
      const bytes = bill(g, row.selection)
      assert.ok(bytes <= limit)
      assert.equal(bytes, +row.payload_B)
      if (pick)
        assert.equal(pick(history(p, g), g, limit), row.selection, [cap, mode, name, g].join(' '))
      payload[p] += bytes
      for (let t = 0; t < 32; t++) {
        const e = cellErrors.get([name, g, t].join('/'))
        if (e) error[p] += e[+row.selection[t]] / 20
      }
    }
    if (mode === 'strict') assert.ok(payload.every((n) => n + extras <= best.cost))
    if (mode === 'browser') {
      const modeled = mean(payload) + 256 * 200
      assert.ok(options.every((o) => Math.abs(o.cost / modeled - 1) <= 0.01))
    }
    const aggregate = (group, indices) => {
      const ref = mean(indices.map((i) => best.error[i]))
      const tiled = mean(indices.map((i) => error[i]))
      const bytes = mean(indices.map((i) => payload[i]))
      const row = {
        reference_Mbps: wire(best.cost),
        media_Mbps: media(bytes),
        inclusive_Mbps: wire(bytes + extras),
        lower_MSE_pct: reduction(ref, tiled),
        gain_dB: db(ref, tiled),
        won: indices.filter((i) => error[i] < best.error[i]).length,
        count: indices.length
      }
      if (group !== 'stress') results.set([mode, cap, group].join('/'), row)
      return row
    }
    paths.forEach((name, i) => aggregate(name, [i]))
    const all = aggregate(
      'all',
      paths.map((_, i) => i)
    )
    const tail = aggregate(
      'stress',
      stress.map((name) => paths.indexOf(name))
    )
    console.log(
      mode.padEnd(8),
      all.inclusive_Mbps.toFixed(6),
      'vs',
      all.reference_Mbps.toFixed(6),
      'Mb/s',
      all.lower_MSE_pct.toFixed(4) + '% lower MSE',
      all.gain_dB.toFixed(4) + ' dB',
      all.won + '/24',
      'stress reduction',
      tail.lower_MSE_pct.toFixed(4) + '%'
    )
  }
}
assert.equal(results.size, 225)
{
  const published = parse(read('paths.csv'))
  const remaining = new Set(results.keys())
  for (const r of published) {
    const key = [r.case, r.cap, r.group].join('/')
    assert.ok(remaining.delete(key), 'Duplicate or unexpected result ' + key)
    for (const [field, expected] of Object.entries(results.get(key))) {
      const tolerance =
        { reference_Mbps: 5.01e-8, lower_MSE_pct: 1e-6, gain_dB: 1e-7, won: 0, count: 0 }[field] ??
        1e-10
      assert.ok(r[field]?.length)
      close(+r[field], expected, tolerance, key + ' ' + field)
    }
  }
  assert.equal(remaining.size, 0, 'Missing public results')
  console.log('Matched all 225 rows of benchmarks/paths.csv')
}
if (values.replay) console.log('Replayed all 4,320 benchmark choices.')
