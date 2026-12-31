import { fov } from './projection.mjs'

// Sample by time, including the seam, instead of assuming a fixed display Hz.
export class History {
  constructor() {
    this.samples = []
  }
  add(t, y, p) {
    if (!Number.isFinite(t) || !Number.isFinite(y) || !Number.isFinite(p))
      throw RangeError('Expected finite time, yaw and pitch')
    const list = this.samples,
      latest = list.at(-1)
    if (latest && t < latest[0]) return
    if (latest) y += 360 * Math.round((latest[1] - y) / 360)
    if (latest && latest[0] === t) list.pop()
    list.push([t, y, p])
    while (list.length > 2 && list[1][0] < t - 1400) list.shift()
  }
  at(t) {
    if (!Number.isFinite(t)) throw RangeError('Expected finite time')
    const a = this.samples
    if (!a.length) throw Error('Missing viewport')
    let i = a.length - 1
    return Array.from({ length: 73 }, (_, k) => {
      const target = t - (k * 1000) / 60
      while (i > 0 && a[i][0] > target) i--
      const [s, x, y] = a[i],
        n = a[i + 1]
      if (!n || s >= target) return [x, y]
      const w = (target - s) / (n[0] - s)
      return [x + (n[1] - x) * w, y + (n[2] - y) * w]
    })
  }
}
/**
 * Bind binary parsing, visibility and allocation to one 2:1 grid.
 * The guide header identifies the subcell sampling, so pass columns explicitly.
 */
export function geometry(cols) {
  if (![4, 8, 10, 16].includes(cols)) throw RangeError('Unsupported grid width')
  // PVWBA chooses one rendition per tile in a 500 ms group.
  // The guide holds byte costs followed by square-root-quantized error estimates.
  const GROUPS = 20,
    TILES = (cols * cols) / 2,
    LEVELS = 7
  const PER_GROUP = TILES * LEVELS,
    ENTRIES = GROUPS * PER_GROUP
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v)),
    deg = Math.PI / 180

  /** Decode a PVB guide from an ArrayBuffer or Uint8Array. Prices are little-endian. */
  function readGuide(bytes) {
    const u = new Uint8Array(bytes),
      side = u[3]
    if (
      String.fromCharCode(...u.subarray(0, 3)) !== 'PVB' ||
      ![1, 2, 4, 8].includes(side) ||
      u.length !== 4 + ENTRIES * (4 + side ** 2)
    )
      throw Error('Invalid quality guide')
    const data = new DataView(u.buffer, u.byteOffset, u.byteLength)
    const prices = [],
      error = []
    for (let group = 0; group < GROUPS; group++) {
      const offset = group * PER_GROUP
      const rates = Uint32Array.from({ length: PER_GROUP }, (_, index) =>
        data.getUint32(4 + 4 * (offset + index), true)
      )
      if (rates.includes(0)) throw Error('Missing tile price')
      prices.push(rates)
      const start = 4 + ENTRIES * 4 + offset * side ** 2
      const cells = u.subarray(start, start + PER_GROUP * side ** 2)
      error.push(Float64Array.from(cells, (value) => ((value * 40) / 255) ** 2))
    }
    return { prices, error, side }
  }

  // Predict visibility at multiple times during the next group. Each pose adds
  // samples to a 64 × 32 grid. Sublinear weighting protects the edges of a view.
  function forecast(h, side, aspect = 390 / 344, horizontalFovDeg) {
    if (!Number.isFinite(aspect) || aspect <= 0) throw RangeError('Invalid aspect ratio')
    if (
      horizontalFovDeg !== undefined &&
      !(Number.isFinite(horizontalFovDeg) && horizontalFovDeg > 0 && horizontalFovDeg < 180)
    )
      throw RangeError('Invalid field of view')
    const area = side ** 2,
      weights = new Float64Array(TILES * area),
      n = 64,
      m = 32,
      raw = new Float64Array(2048)
    const fx =
        horizontalFovDeg === undefined ? fov(aspect)[0] : Math.tan((horizontalFovDeg / 2) * deg),
      fy = fx / aspect
    // Estimate angular velocity from 100 ms intervals of unwrapped yaw and pitch.
    const steps = Array.from({ length: 10 }, (_, i) =>
      [0, 1].map((j) => (h[i * 6][j] - h[i * 6 + 6][j]) * 10)
    )
    const avg = [0, 1].map((j) => steps.slice(0, 5).reduce((a, v) => a + v[j], 0) / 5)
    const sd = [0, 1].map((j) =>
      Math.sqrt(steps.slice(0, 5).reduce((a, v) => a + (v[j] - avg[j]) ** 2, 0) / 5)
    )
    const [a, b] = steps
    const smooth =
      sd[0] < Math.max(7, 0.29 * Math.abs(avg[0])) &&
      Math.abs(a[0] - avg[0]) < Math.max(16, 0.51 * Math.abs(avg[0]))
    const risk = !smooth && steps.some((v) => Math.abs(v[0]) > 130) ? 0.12 : 0.04
    const brake = a[0] * b[0] > 0 && Math.abs(a[0]) < 0.6 * Math.abs(b[0])
    const fast = [0, 1].map((j) => clamp(0.68 * a[j] + 0.32 * b[j], j ? -100 : -360, j ? 100 : 360))
    const cruise = avg.map((v, j) => (sd[j] < Math.max(8, 0.29 * Math.abs(v)) ? v : 0.7 * fast[j]))
    const poses = new Map()
    function add(pos, w, v = [0, 0], t = 0) {
      if (!w) return
      const yaw = pos[0] + v[0] * t,
        pitch = clamp(pos[1] + v[1] * t, -86, 86)
      const k = yaw + ',' + pitch
      if (poses.has(k)) poses.get(k)[2] += w
      else poses.set(k, [yaw, pitch, w])
    }
    // Extrapolate smooth turns into the group. For erratic turns, also
    // sample recent directions and nearby views in case the viewer reverses.
    const spin = smooth && Math.abs(avg[0]) > 150
    if (smooth) {
      for (const dt of [0.37, 0.49, 0.61, 0.73, 0.84])
        add(h[0], ((1 - risk) * (spin ? 1 : 0.92)) / 5, cruise, dt)
      if (!spin) add(h[0], (1 - risk) * 0.08, fast, brake ? 0.12 : 0.28)
    } else {
      add(h[0], (1 - risk) * 0.5, fast, brake ? 0.12 : 0.28)
      add(h[0], (1 - risk) * 0.25)
      for (const dt of [0.38, 0.56, 0.76]) add(h[0], (1 - risk) / 12, fast, dt)
    }
    for (const dy of [-87, -47, 47, 87]) add([h[0][0] + dy, h[0][1]], risk / 8)
    for (const j of [15, 30, 45, 60]) add(h[j], risk / 8)
    for (const [angle, pitch, w] of poses.values()) {
      const s = Math.sin(pitch * deg),
        c = Math.cos(pitch * deg),
        u = 0.5 + angle / 360
      for (let j = 0; j < 36; j++) {
        const y = fy - (j + 0.5) * ((2 * fy) / 36),
          z = c - s * y,
          lat = s + c * y
        for (let i = 0; i < 42; i++) {
          const x = (i + 0.5) * ((2 * fx) / 42) - fx,
            rot = u + Math.atan2(x, z) / (2 * Math.PI)
          const ix = Math.floor((rot - Math.floor(rot)) * n),
            iy = clamp(
              Math.floor((0.5 - Math.atan2(lat, Math.sqrt(x * x + z * z)) / Math.PI) * m),
              0,
              m - 1
            )
          raw[iy * 64 + ix] += w
        }
      }
    }

    // Keep the release's angular sampling and weighting. Split a bin by
    // overlap area when a guide quadrant crosses that bin (10 by 5 only).
    const step = n / (cols * side)
    for (let i = 0; i < raw.length; i++) {
      if (!raw[i]) continue
      const x = i % n,
        y = Math.floor(i / n),
        power = Math.pow(raw[i], 0.75)
      for (let j = Math.floor(y / step); j < Math.ceil((y + 1) / step); j++) {
        const dy = Math.min(y + 1, (j + 1) * step) - Math.max(y, j * step)
        for (let k = Math.floor(x / step); k < Math.ceil((x + 1) / step); k++) {
          const dx = Math.min(x + 1, (k + 1) * step) - Math.max(x, k * step)
          const tile = Math.floor(j / side) * cols + Math.floor(k / side)
          weights[tile * area + (j % side) * side + (k % side)] += power * dx * dy
        }
      }
    }
    return weights
  }
  // Merge Pareto frontiers to solve exactly, with one entry per tile.
  // Retain backpointers only. A scratch buffer grows with the current frontier.
  function makeSolver() {
    function buf(len) {
      return { cost: new Float64Array(len), loss: new Float64Array(len), prev: new Int32Array(len) }
    }
    let last = buf(256),
      best = buf(256),
      next = buf(256)
    const links = [],
      floor = new Float64Array(TILES + 1)
    return function solve(err, cost, limit) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw RangeError('Invalid byte limit')
      if (err?.length !== PER_GROUP || cost?.length !== PER_GROUP)
        throw RangeError('Expected one loss and byte count per rendition of every tile')
      // Leave enough bytes for the least expensive versions of all remaining tiles.
      for (let i = TILES - 1; i >= 0; i--) {
        let min = Infinity
        for (let k = 0; k < LEVELS; k++) {
          const index = LEVELS * i + k
          const bytes = cost[index]
          if (!Number.isSafeInteger(bytes) || bytes < 0) throw RangeError('Invalid tile price')
          if (!Number.isFinite(err[index])) throw RangeError('Invalid tile loss')
          min = Math.min(min, bytes)
        }
        floor[i] = floor[i + 1] + min
      }
      if (limit < floor[0]) throw Error('Insufficient tile budget')
      last.cost[0] = 0
      last.loss[0] = 0
      let len = 1
      for (let t = 0; t < TILES; t++) {
        let n = 0
        const offset = t * 7,
          ceiling = limit - floor[t + 1]
        for (let q = 0; q < 7; q++) {
          const price = cost[offset + q],
            loss = err[offset + q]
          let dominated = false
          for (let k = 0; k < 7; k++) {
            const c = cost[offset + k],
              e = err[offset + k]
            if (c <= price && e <= loss && (c < price || e < loss || k < q)) {
              dominated = true
              break
            }
          }
          if (dominated || price + last.cost[0] > ceiling) continue
          // Merge the sorted frontiers, discarding dominated cost and error pairs.
          // The low three bits of each backpointer store the selected level.
          if (next.cost.length < n + len) next = buf(2 * (n + len))
          let a = 0,
            b = 0,
            j = 0
          const nc = next.cost,
            nl = next.loss,
            np = next.prev,
            bc = best.cost,
            bl = best.loss,
            bp = best.prev,
            lc = last.cost,
            ll = last.loss
          while (a < n || b < len) {
            let x, y, z
            if (b === len || (a < n && bc[a] <= lc[b] + price)) {
              x = bc[a]
              y = bl[a]
              z = bp[a++]
            } else {
              x = lc[b] + price
              y = ll[b] + loss
              z = (b++ << 3) | q
            }
            if (x > ceiling) break
            if (j && y >= nl[j - 1]) continue
            if (j && x === nc[j - 1]) j--
            nc[j] = x
            nl[j] = y
            np[j++] = z
          }
          n = j
          const tmp = best
          best = next
          next = tmp
        }
        if (n === 0) throw Error('Tile selection failed')
        if (!links[t] || links[t].length < n) links[t] = new Int32Array(n * 2)
        links[t].set(best.prev.subarray(0, n))
        const tmp = last
        last = best
        best = tmp
        len = n
      }
      let at = len - 1,
        out = ''
      for (let t = TILES - 1; t >= 0; t--) {
        const r = links[t][at]
        out = (r & 7) + out
        at = r >>> 3
      }
      return out
    }
  }
  /** Build a reusable selector. Inputs are newest-first 60 Hz poses in degrees,
   * a zero-based group, byte limit, aspect ratio and optional horizontal FOV.
   * The result is a row-major string of rendition indices (0 through 6).
   */
  function allocator(guide) {
    if (
      ![1, 2, 4, 8].includes(guide?.side) ||
      guide.prices?.length !== GROUPS ||
      guide.error?.length !== GROUPS ||
      guide.prices.some((row) => row?.length !== PER_GROUP) ||
      guide.error.some((row) => row?.length !== PER_GROUP * guide.side ** 2)
    )
      throw Error('Guide dimensions do not match grid')
    const { side, prices, error } = guide,
      solve = makeSolver()
    return (h, g, limit, aspect, horizontalFovDeg) => {
      if (!Number.isInteger(g) || g < 0 || g >= GROUPS) throw RangeError('Invalid group')
      if (!Number.isSafeInteger(limit) || limit < 0) throw RangeError('Invalid byte limit')
      if (
        !h ||
        h.length < 73 ||
        !h.every((pose) => Number.isFinite(pose?.[0]) && Number.isFinite(pose?.[1]))
      )
        throw RangeError('Expected at least 73 finite poses')
      const a = side * side,
        w = forecast(h, side, aspect, horizontalFovDeg),
        err = error[g],
        scores = new Float64Array(PER_GROUP)
      for (let i = 0; i < PER_GROUP; i++) {
        let loss = 0
        const t = Math.floor(i / 7) * a
        for (let j = 0; j < a; j++) loss += err[i * a + j] * w[t + j]
        scores[i] = loss
      }
      return solve(scores, prices[g], limit)
    }
  }

  return { readGuide, allocator, makeSolver }
}

// Shorthand for the 8 × 4 layout used by the included media.
export const { readGuide, makeSolver, allocator } = geometry(8)
