import assert from 'node:assert/strict'
import test from 'node:test'
import { createTileMap } from './tile-map.mjs'

// A display with 360 CSS pixels across the entire map gives 1 degree per pixel.
function fixture(t) {
  const frames = [],
    moves = [],
    capture = [],
    lines = [],
    dots = [],
    fills = []
  let strokes = 0,
    still,
    picture
  const map = {
    width: 960,
    height: 480,
    setPointerCapture: (id) => capture.push(id),
    getBoundingClientRect: () => ({ left: 20, top: 30, width: 360, height: 180 }),
    getContext: () => ({
      canvas: map,
      drawImage() {},
      beginPath() {},
      moveTo() {},
      stroke() {},
      fill() {},
      lineTo(x, y) {
        lines.push([x, y])
      },
      arc(x, y) {
        dots.push([x, y])
      }
    })
  }
  const cells = {
    strokeRect() {
      strokes++
    },
    fillRect() {
      fills.push(this.fillStyle)
    },
    drawImage() {}
  }
  const surface = { getContext: () => cells }
  for (const [key, value] of Object.entries({
    document: { createElement: () => surface },
    Image: class {
      constructor() {
        picture = this
      }
    },
    requestAnimationFrame(callback) {
      frames.push(callback)
      return frames.length
    }
  })) {
    const previous = globalThis[key]
    globalThis[key] = value
    t.after(() => {
      if (previous === undefined) delete globalThis[key]
      else globalThis[key] = previous
    })
  }
  const api = createTileMap(map, {
    move(y, p) {
      moves.push([y, p])
      api.show(y, p)
    },
    aspect: () => 1.22,
    onStill(s) {
      still = s
    }
  })
  function draw() {
    assert.ok(frames.length <= 1)
    frames.shift()?.()
    assert.equal(frames.length, 0)
  }
  function fire(type, x = 180, y = 90, opts = {}) {
    map['on' + type]({
      clientX: x + 20,
      clientY: y + 30,
      pointerId: 1,
      button: 0,
      isPrimary: true,
      ...opts
    })
  }
  api.show(0, 0)
  draw()
  return {
    api,
    moves,
    capture,
    lines,
    dots,
    fills,
    picture,
    still: () => still,
    strokes: () => strokes,
    draw,
    fire
  }
}

test('the still preserves the latest allocation and movement reuses cached tiles', (t) => {
  const { api, picture, still, strokes, draw, fills } = fixture(t)
  api.allocate(8)
  assert.equal(strokes(), 32)
  api.allocate(8, Array(32).fill(50))
  picture.naturalWidth = 1056
  picture.onload()
  draw()
  assert.equal(picture.src, '/map.jpg')
  assert.equal(still(), api.surface)
  assert.equal(strokes(), 96)
  assert.equal(fills.at(-1), 'rgba(185,255,52,0.78)')
  api.show(-185, -20)
  api.show(-171, 32)
  draw()
  assert.equal(strokes(), 96)
  api.allocate(10)
  assert.equal(strokes(), 146)
})

test('dragging from inside the projected view keeps the grab offset and batches moves', (t) => {
  const { fire, moves, capture, draw } = fixture(t)
  fire('pointerdown', 200, 80)
  fire('pointermove', 201, 82)
  draw()
  assert.deepEqual(moves, [])
  assert.deepEqual(capture, [1])
  fire('pointermove', 210, 85)
  fire('pointermove', 230, 91)
  fire('pointermove', 300, 115, { pointerId: 2 })
  draw()
  assert.deepEqual(moves, [[30, -11]])
  fire('pointerup', 235, 92)
  fire('lostpointercapture')
  fire('pointermove', 300, 98)
  draw()
  assert.deepEqual(moves, [
    [30, -11],
    [35, -12]
  ])
})

test('taps inside or outside the outline recenter and captured drags can cross the seam', (t) => {
  const { api, fire, moves, draw, dots, lines } = fixture(t)
  fire('pointerdown', 225, 90)
  fire('pointerup', 225, 90)
  draw()
  assert.deepEqual(moves.at(-1), [45, 0])
  fire('pointerdown', 350, 90)
  draw()
  assert.equal(moves.at(-1)[0], 170)
  fire('pointermove', 370, -20)
  draw()
  assert.deepEqual(moves.at(-1), [190, 84])
  fire('pointerup', 370, -20)
  draw()
  api.show(180, 0)
  draw()
  assert.deepEqual(dots.slice(-2), [
    [0, 240],
    [960, 240]
  ])
  assert.ok(lines.flat().every(Number.isFinite))
  fire('pointerdown', 4, 90)
  fire('pointerup', 4, 90)
  draw()
  assert.equal(moves.at(-1)[0], 184)
})

test('non-primary pointers, secondary buttons and cancelled captures cannot steer', (t) => {
  const { fire, moves, capture, draw } = fixture(t)
  fire('pointerdown', 220, 70, { isPrimary: false })
  fire('pointerdown', 210, 60, { button: 2 })
  assert.deepEqual(capture, [])
  for (const event of ['lostpointercapture', 'pointercancel']) {
    fire('pointerdown', 182, 90)
    fire('pointermove', 240, 90)
    fire(event)
    fire('pointermove', 272, 90)
    fire('pointerup', 272, 90)
    draw()
  }
  assert.deepEqual(moves, [])
})

test('a delayed still cannot replace the selected group mosaic', (t) => {
  const { api, picture, still, strokes, draw } = fixture(t)
  api.allocate(8, Array(32).fill(8), {})
  picture.naturalWidth = 1056
  picture.onload()
  draw()
  assert.equal(still(), undefined)
  assert.equal(strokes(), 32)
})
