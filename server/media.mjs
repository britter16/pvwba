import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { geometry } from '../js/selector.mjs'

const tiers = 7
const framesPerGroup = 10

function verifiedFile(path, record) {
  const bytes = statSync(path).size
  if (bytes !== record?.bytes || bytes > 64 * 1024 * 1024) {
    throw new Error('Unexpected file length for ' + path)
  }
  const data = readFileSync(path)
  if (createHash('sha256').update(data).digest('hex') !== record.sha256) {
    throw new Error('Checksum mismatch for ' + path)
  }
  return data
}

// Banks contain an absolute little-endian offset for each access unit and one
// terminal offset. Keep the data in memory and share the read-only bytes.
function openBank(data, tiles, prices) {
  const count = tiles * tiers * framesPerGroup
  const offsets = new Uint32Array(count + 1)
  for (let i = 0; i <= count; i++) offsets[i] = data.readUInt32LE(i * 4)
  if (offsets[0] !== (count + 1) * 4 || offsets[count] !== data.length) {
    throw new Error('Invalid media index')
  }
  for (let i = 0; i < count; i++) {
    const size = offsets[i + 1] - offsets[i]
    if (size < 7 || size > 0xffffff) throw new Error('Invalid HEVC access unit length')
  }
  for (let tile = 0; tile < tiles; tile++) {
    for (let level = 0; level < tiers; level++) {
      const i = (level * tiles + tile) * framesPerGroup
      if (offsets[i + framesPerGroup] - offsets[i] !== prices[tile * tiers + level]) {
        throw new Error('Guide price differs from encoded payload')
      }
    }
  }
  return (level, tile, tick) => {
    const i = (level * tiles + tile) * framesPerGroup + tick
    return data.subarray(offsets[i], offsets[i + 1])
  }
}

export function price(selection, prices) {
  let bytes = 0
  for (let tile = 0; tile < selection.length; tile++) {
    bytes += prices[tile * tiers + Number(selection[tile])]
  }
  return bytes
}

export function loadMedia(folder, { metadataOnly = false } = {}) {
  const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'))
  const { columns, rows, tiles, groups, levels } = manifest
  if (
    manifest.version !== 1 ||
    columns !== 2 * rows ||
    tiles !== columns * rows ||
    manifest.width !== 5120 ||
    manifest.height !== 2560 ||
    manifest.fps !== 20 ||
    groups !== 20 ||
    manifest.framesPerGroup !== framesPerGroup ||
    !Array.isArray(levels) ||
    levels.length !== tiers ||
    !levels.every(
      (l) =>
        Number.isInteger(l.edge) &&
        l.edge >= 64 &&
        l.edge <= 5120 / columns &&
        l.edge % 2 === 0 &&
        l.codedEdge === Math.ceil(l.edge / 8) * 8 &&
        [30, 60, 63, 90, 93, 120].includes(l.level) &&
        Number.isInteger(l.qp)
    ) ||
    !Array.isArray(manifest.banks) ||
    manifest.banks.length !== groups
  )
    throw new Error('Unsupported PVWBA media manifest')
  const guide = verifiedFile(join(folder, 'guide.bin'), manifest.guide)
  const { prices, error, side } = geometry(columns).readGuide(guide)
  // A relay can check the advertised sizes and guide without reading banks.
  const header = (tiles * tiers * framesPerGroup + 1) * 4
  for (const [index, record] of manifest.banks.entries()) {
    const length = prices[index].reduce((sum, bytes) => sum + bytes, header)
    if (
      record?.bytes !== length ||
      length > 64 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(record.sha256)
    ) {
      throw new Error('Media metadata differs from guide at group ' + index)
    }
  }
  const banks = metadataOnly
    ? []
    : manifest.banks.map((record, index) =>
        openBank(verifiedFile(join(folder, 'banks', index + '.bin'), record), tiles, prices[index])
      )
  // Average subcell errors are only used for loss of a control message.
  const loss = error.map((group) =>
    Float64Array.from({ length: tiers * tiles }, (_, i) => {
      let sum = 0
      for (let j = 0; j < side * side; j++) sum += group[i * side * side + j]
      return sum / (side * side)
    })
  )
  const floor = '0'.repeat(tiles)
  const minimum = Math.max(...prices.map((group) => price(floor, group)))
  return { manifest, guide, banks, prices, loss, floor, minimum }
}

// Half-second allowances. The 5 and 10 Mb/s playback profiles each use 88%
// of the nominal payload budget before reserve and per-frame descriptors.
const budgets = new Map([
  [1.5, 81941.65],
  [2, 109982.1],
  [3, 165131.35],
  [5, 275000],
  [10, 550000]
])

// Compute every allowed cap using the same recording, framing and session
// reserve. Do not advertise a cap that cannot carry even the base mosaic.
export function profiles(media, reserve) {
  if (!Number.isFinite(reserve) || reserve < 0 || reserve > 0.25)
    throw new Error('Invalid media reserve')
  const framing = framesPerGroup * (128 + 4 * media.manifest.tiles)
  const result = new Map()
  for (const [cap, bytes] of budgets) {
    const limit = Math.floor(bytes * (1 - reserve)) - framing
    if (limit >= media.minimum) result.set(cap, { cap, reserve, limit })
  }
  return result
}

export function profile(url, media) {
  const cap = Number(url.searchParams.get('cap') ?? 2)
  const reserve = Number(url.searchParams.get('reserve') ?? 0)
  if (!budgets.has(cap)) throw new Error('Invalid media profile')
  const requested = profiles(media, reserve).get(cap)
  if (!requested) throw new Error('Profile too small for a complete panorama')
  return requested
}

// Byte zero carries status in the low two bits and twice the applied Mb/s
// in the high six bits. Zero in the high bits means the negotiated initial
// profile and preserves the original wire format for fixed-budget clients.
// Lead, u16 little-endian lateness and the per-tile descriptors are unchanged.
export function pack(bank, choice, tick, latenessMs, capCode = 0) {
  const { selection, status, lead } = choice
  const units = Array.from(selection, (level, tile) => bank(Number(level), tile, tick))
  let offset = 4 + 4 * units.length
  const packet = Buffer.alloc(offset + units.reduce((sum, unit) => sum + unit.length, 0))
  packet[0] = (capCode << 2) | status
  packet[1] = lead
  packet.writeUInt16LE(Math.max(0, Math.min(65535, latenessMs)), 2)
  for (const [tile, unit] of units.entries()) {
    packet.writeUInt32LE(Number(selection[tile]) * 0x1000000 + unit.length, 4 + tile * 4)
    packet.set(unit, offset)
    offset += unit.length
  }
  return packet
}
