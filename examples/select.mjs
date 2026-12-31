import { readFileSync } from 'node:fs'
import { geometry, History } from 'pvwba'

// The bundled 8 × 4 guide contains the measured size and error of each rendition.
const { readGuide, allocator } = geometry(8)
const guide = readGuide(readFileSync(new URL(import.meta.resolve('pvwba/guide.bin'))))
const select = allocator(guide)

// Two consecutive viewport samples (milliseconds, yaw°, pitch°) cross the seam.
const view = new History()
view.add(0, 177, -4)
view.add(100, -179, -5)

// Budget only the coded video for the next 500 ms. Keep the plan as a string.
const group = 0
const limitBytes = 105876
const plan = select(view.at(100), group, limitBytes, 390 / 344)
const bytes = [...plan].reduce(
  (sum, level, tile) => sum + guide.prices[group][7 * tile + Number(level)],
  0
)
console.log(JSON.stringify({ group, plan, bytes, limitBytes }))
