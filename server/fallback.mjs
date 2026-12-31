import { price } from './media.mjs'

// A fresh choice is valid only for its own keyframe. When an update is
// missing, infer coarse priorities from the previous choice, not its bytes.
const rank = [0, 1, 2, 6, 5, 4, 3]

export function fallback(group, previous, media, { cap, limit }) {
  const age = previous ? group - previous.group : Infinity
  if (age >= 3) return { selection: media.floor, status: 2, lead: 0 }

  const index = group % media.manifest.groups
  const prices = media.prices[index]
  const losses = media.loss[index]
  const tiles = media.manifest.tiles
  const floor = price(media.floor, prices)
  const reduced =
    age === 1
      ? floor + Math.floor((limit - floor) * 0.7)
      : Math.floor((0.55 * 62500 * cap) / 1.05) - 10 * (128 + 4 * tiles)
  const allowance = Math.max(floor, Math.min(limit, reduced))
  const prior = Array.from(previous.selection, (tier) => rank[Number(tier)] ** 2)
  const mass = prior.reduce((sum, weight) => sum + weight, 0)
  const mix = mass ? (0.8 * (4 - age)) / 3 : 0
  const weights = prior.map((weight) => (1 - mix) / tiles + (mix * weight) / (mass || 1))

  // Begin with each tile's cheapest level and buy affordable improvements
  // in descending weighted benefit per byte. Costs must strictly increase.
  const selected = new Uint8Array(tiles)
  let spent = 0
  for (let tile = 0; tile < tiles; tile++) {
    const first = tile * 7
    let best = first
    for (let i = first + 1; i < first + 7; i++) {
      if (prices[i] < prices[best] || (prices[i] === prices[best] && losses[i] < losses[best]))
        best = i
    }
    selected[tile] = best - first
    spent += prices[best]
  }
  for (;;) {
    let target = -1,
      level = 0,
      ratio = 0,
      extra = 0
    for (let tile = 0; tile < tiles; tile++) {
      const old = tile * 7 + selected[tile]
      for (let q = 0; q < 7; q++) {
        const i = tile * 7 + q
        const cost = prices[i] - prices[old]
        if (cost <= 0 || spent + cost > allowance || losses[i] >= losses[old]) continue
        const gain = (weights[tile] * (losses[old] - losses[i])) / cost
        if (gain > ratio || (gain === ratio && cost > extra)) {
          target = tile
          level = q
          ratio = gain
          extra = cost
        }
      }
    }
    if (target < 0) return { selection: selected.join(''), status: 1, lead: 0 }
    selected[target] = level
    spent += extra
  }
}
