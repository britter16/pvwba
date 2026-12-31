// Run with Node.js 24. Stdout is CSV. Add --paths for the paired path results.
// Compare the full 32-tile policy with three alternatives at equal total ceilings.
// Positive reductions mean lower pooled viewport luma MSE with the full policy.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { allowance } from './budget.mjs'
import { geometry } from 'pvwba'

const { allocator, readGuide } = geometry(8)

const { values } = parseArgs({ options: { paths: { type: 'boolean' } } })
const read = (file) => readFileSync(new URL(file, import.meta.url))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const hashes = new Map(
  read('SHA256SUMS')
    .toString()
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(/\s+/).reverse())
)
function fixture(file) {
  const bytes = read(file)
  assert.equal(sha(bytes), hashes.get(file), file)
  return file.endsWith('.gz') ? gunzipSync(bytes) : bytes
}

// Benchmark tables have simple fields without embedded commas or quotes.
function table(file) {
  const [header, ...rows] = fixture(file).toString().trim().split(/\r?\n/)
  const keys = header.split(',')
  return rows.map((row) => {
    const fields = row.split(',')
    return Object.fromEntries(keys.map((name, i) => [name, fields[i]]))
  })
}

const packed = fixture('../media/ski/guide.bin')
const guide = readGuide(packed)
const pick = allocator(guide)
const groups = 20
const overheadBytes = 200 * 260 + groups * 168 + packed.length + 128
const modeledMbps = (bytes) => (bytes * 8 * 1.05) / 1e7
const mean = (items) => items.reduce((sum, x) => sum + x, 0) / items.length

// Average the four dequantized error estimates for each (group, tile, level).
// Preserve the grid, visibility weights, byte prices and original guide charge.
// This tests the information in spatial error estimates at fixed overhead.
assert.equal(guide.side, 2)
const averaged = guide.error.map((row) => {
  const copy = row.slice()
  for (let i = 0; i < row.length; i += 4) {
    copy.fill(mean(row.subarray(i, i + 4)), i, i + 4)
  }
  return copy
})
const pickMean = allocator({ ...guide, error: averaged })

// Model a compact guide in memory. Keep the header and every 32-bit price,
// but encode one byte per rendition. Uint8ClampedArray rounds ties to even
// and clips to [0, 255], as in the encoder. The inputs here are the means
// of the decoded quadrant estimates, not fresh measurements of the source.
const entries = groups * 32 * 7
const start = 4 + entries * 4
const compactBytes = new Uint8ClampedArray(start + entries)
compactBytes.set(packed.subarray(0, start))
compactBytes[3] = 1
let offset = start
for (const row of averaged) {
  for (let i = 0; i < row.length; i += 4) {
    compactBytes[offset++] = Math.sqrt(row[i]) * (255 / 40)
  }
}
assert.equal(offset, compactBytes.length)
const compact = readGuide(compactBytes)
assert.deepEqual(compact.prices, guide.prices)
// Repeat the reconstructed value so the selector's 2 × 2 visibility
// sampling is identical to the fixed-overhead mean comparison.
const expanded = compact.error.map((row) =>
  Float64Array.from({ length: row.length * 4 }, (_, i) => row[Math.floor(i / 4)])
)
const pickCompact = allocator({ ...guide, error: expanded })
const savedBytes = packed.length - compactBytes.length
const savedPerGroup = savedBytes / groups
const compactOverhead = overheadBytes - savedBytes
assert.equal(savedPerGroup, 672)
assert.equal(compactOverhead, 77892)

const poses = new Map()
for (const r of table('data/poses.csv.gz')) {
  if (!poses.has(r.path)) poses.set(r.path, [])
  const samples = poses.get(r.path)
  assert.equal(+r.i, samples.length)
  samples.push([+r.yaw, +r.pitch])
}
const paths = [...poses.keys()]
assert.equal(paths.length, 24)
assert.equal(paths.filter((name) => name.startsWith('stress')).length, 4)

// Match grids.mjs. At 60 Hz the last observation leads the group by nine
// samples. The displayed path changes 12 samples after each source boundary.
// Starting at group 4, all 73 observations belong to the current path.
function history(p, g) {
  const latest = (p * groups + g) * 30 - 9
  const result = []
  for (let k = 0; k < 73; k++) {
    const i = latest - k
    const block = Math.max(0, Math.floor((i - 12) / 600))
    if (g >= 4) assert.equal(block, p)
    const [yaw, pitch] = poses.get(paths[block])[Math.max(0, i - block * 600)]
    const turns = k ? Math.round((result[k - 1][0] - yaw) / 360) : 0
    result.push([yaw + turns * 360, pitch])
  }
  return result
}

// Decoded contributions are for scoring only. Index order is path, group,
// tile, then level. The allocator sees only the guide and its pose input.
const errors = fixture('data/grids/8col-errors.f64.gz')
assert.equal(errors.length, paths.length * groups * 32 * 7 * 8)
function score(code, p, g, limitBytes) {
  assert.match(code, /^[0-6]{32}$/)
  let payload = 0
  let mse = 0
  for (let tile = 0; tile < 32; tile++) {
    const entry = tile * 7 + Number(code[tile])
    payload += guide.prices[g][entry]
    mse += errors.readDoubleLE(((p * groups + g) * 32 * 7 + entry) * 8)
  }
  assert(payload <= limitBytes)
  return { payload, mse }
}

const published = table('grid-paths.csv').filter((r) => +r.tiles === 32)
const choices = table('data/choices.csv.gz').filter((r) => r.case === 'strict')
assert.equal(choices.length, 1440)
function replay(p, cap, limitBytes) {
  const path = paths[p]
  const full = []
  const held = []
  const uniform = []
  const reduced = []
  const compactLimit = limitBytes + savedPerGroup
  assert.equal(compactOverhead + groups * compactLimit, overheadBytes + groups * limitBytes)
  for (let g = 0; g < groups; g++) {
    const h = history(p, g)
    const code = pick(h, g, limitBytes)
    // Repeat the latest observable pose, preserving the selector's fixed
    // side-view protection and removing all motion and older directions.
    const frozen = pick(h.map(() => h[0]), g, limitBytes)
    const collapsed = pickMean(h, g, limitBytes)
    const small = pickCompact(h, g, compactLimit)
    const measured = score(code, p, g, limitBytes)
    full.push(measured)
    held.push(score(frozen, p, g, limitBytes))
    uniform.push(score(collapsed, p, g, limitBytes))
    reduced.push(score(small, p, g, compactLimit))
    // The release stores individual choices at 1.5, 2 and 3 Mb/s only.
    if (cap > 1) {
      const saved = choices.find((r) => +r.cap === cap && r.path === path && +r.group === g)
      assert.equal(code, saved.selection)
      assert.equal(measured.payload, +saved.payload_B)
      assert.equal(limitBytes, +saved.limit_B)
    }
  }
  const rate = (run, overhead = overheadBytes) =>
    modeledMbps(run.reduce((sum, r) => sum + r.payload, overhead))
  const mse = (run, start = 0) => mean(run.slice(start).map((r) => r.mse))
  const expected = published.find((r) => +r.cap === cap && r.path === path)
  assert(Math.abs(mse(full) - +expected.mse) < 1e-8)
  assert(Math.abs(rate(full) - +expected.actual_Mbps) < 1e-12)
  const summary = (run, overhead) => ({
    mbps: rate(run, overhead),
    mse: mse(run),
    tail: mse(run, 4)
  })
  return {
    path,
    full: summary(full),
    hold: summary(held),
    mean: summary(uniform),
    compact: summary(reduced, compactOverhead)
  }
}

function summarize(cap, limitBytes, baseline, cohort, rows) {
  const avg = (policy, key) => mean(rows.map((r) => r[policy][key]))
  const reduction = (key) => 100 * (1 - avg('full', key) / avg(baseline, key))
  const gains = rows.map((r) => 100 * (1 - r.full.mse / r[baseline].mse)).sort((a, b) => a - b)
  const middle = Math.floor(gains.length / 2)
  const wins = gains.filter((x) => x > 0).length
  const losses = gains.filter((x) => x < 0).length
  return {
    cap,
    group_B: limitBytes,
    baseline_group_B: baseline === 'compact' ? limitBytes + savedPerGroup : limitBytes,
    baseline,
    cohort,
    paths: rows.length,
    full_Mbps: avg('full', 'mbps'),
    baseline_Mbps: avg(baseline, 'mbps'),
    full_mse: avg('full', 'mse'),
    baseline_mse: avg(baseline, 'mse'),
    reduction_pct: reduction('mse'),
    median_path_pct: (gains[middle] + gains[gains.length - 1 - middle]) / 2,
    wins,
    ties: rows.length - wins - losses,
    losses,
    last16_full_mse: avg('full', 'tail'),
    last16_baseline_mse: avg(baseline, 'tail'),
    last16_reduction_pct: reduction('tail')
  }
}

const output = []
for (const cap of [1, 1.5, 2, 3]) {
  const limitBytes = allowance(32, cap)
  const rows = paths.map((_, p) => replay(p, cap, limitBytes))
  const stress = (r) => r.path.startsWith('stress')
  const cohorts = values.paths
    ? rows.map((row) => [row.path, [row]])
    : [
        ['all', rows],
        ['ordinary', rows.filter((r) => !stress(r))],
        ['stress', rows.filter(stress)]
      ]
  for (const baseline of ['hold', 'mean', 'compact']) {
    for (const [label, subset] of cohorts) {
      output.push(summarize(cap, limitBytes, baseline, label, subset))
    }
  }
}
console.log(Object.keys(output[0]).join(','))
for (const row of output) {
  const pretty = (x) => (typeof x === 'number' ? Number(x.toFixed(9)) : x)
  console.log(Object.values(row).map(pretty).join(','))
}
