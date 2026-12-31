// Each grid was independently measured on the same source.
export const grids = new Map([
  [8, 4],
  [32, 8],
  [50, 10],
  [128, 16]
])

export function guideURL(count) {
  if (!grids.has(count)) throw RangeError('Unsupported grid')
  const file = count === 32 ? '../media/ski/guide.bin' : './data/grids/guide-' + count + '.bin'
  return new URL(file, import.meta.url)
}

// Winning panorama payloads in bytes per 10 s. Use the same strict accounting
// as the benchmark. The optional reserve applies to the remaining media room.
const reference = { 1: 1146072, 1.5: 1609852, 2: 2183268, 3: 3244132 }
export function allowance(count, rate, reserve = false) {
  if (!grids.has(count) || !Object.hasOwn(reference, rate))
    throw RangeError('Unsupported grid or budget')
  const guideBytes = 4 + 20 * count * 7 * 8
  const extras = 200 * (128 + 4 + 4 * count) + 20 * (128 + 8 + count) + guideBytes + 128
  const available = Math.floor((reference[rate] + 200 * 128 - extras) / 20)
  return Math.floor(available * (reserve ? 0.82 : 1))
}
