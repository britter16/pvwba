// The overview shares the player's lens and the same geographic coordinates.
import { fov, project } from '../js/panorama.mjs'

const rad = Math.PI / 180
const clampPitch = (pitch) => Math.max(-84, Math.min(84, pitch))

// Invert the camera rotation to hit-test the footprint even at a pole or seam.
function inView(longitude, latitude, yaw, pitch, [fx, fy]) {
  const delta = (longitude - yaw) * rad
  const x = Math.cos(latitude * rad) * Math.sin(delta)
  const y = Math.sin(latitude * rad)
  const z = Math.cos(latitude * rad) * Math.cos(delta)
  const c = Math.cos(pitch * rad),
    s = Math.sin(pitch * rad)
  const depth = y * s + z * c
  return depth > 0 && Math.abs(x) <= fx * depth && Math.abs(y * c - z * s) <= fy * depth
}

function outline(context, yaw, pitch, extent) {
  const { width, height } = context.canvas
  const scale = width / 640
  const edge = []
  const [u, v] = project(0, 0, yaw, pitch, extent)
  const center = u - Math.floor(u)
  // Walk the four edges in order, projecting the corners just once.
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 48; j++) {
      const t = j / 24 - 1
      const x = i === 0 ? t : i === 1 ? 1 : i === 2 ? -t : -1
      const y = i === 0 ? 1 : i === 1 ? -t : i === 2 ? -1 : t
      edge.push(project(x, y, yaw, pitch, extent))
    }
  }
  edge.push(edge[0])
  context.beginPath()
  for (const shift of [-1, 0, 1]) {
    const offset = shift - Math.floor(u)
    let previous
    for (const [x, y] of edge) {
      if (previous === undefined || Math.abs(x - previous) > 0.5)
        context.moveTo((x + offset) * width, y * height)
      else context.lineTo((x + offset) * width, y * height)
      previous = x
    }
  }
  context.lineJoin = 'round'
  context.strokeStyle = 'rgba(6,17,20,.5)'
  context.lineWidth = 6 * scale
  context.stroke()
  context.strokeStyle = 'white'
  context.lineWidth = 4 * scale
  context.stroke()
  // Duplicate the dot at the seam so both visible halves follow the drag.
  context.fillStyle = 'white'
  for (const shift of [-1, 0, 1]) {
    const x = (center + shift) * width
    if (x < -6 * scale || x > width + 6 * scale) continue
    context.beginPath()
    context.arc(x, v * height, 6 * scale, 0, Math.PI * 2)
    context.fill()
  }
}

export function createTileMap(map, { move, aspect, onStill }) {
  const context = map.getContext('2d', { alpha: false })
  const { width, height } = map
  const surface = document.createElement('canvas')
  surface.width = width
  surface.height = height
  const cells = surface.getContext('2d', { alpha: false })
  let yaw = 0,
    pitch = -7,
    columns = 8,
    prices,
    usingMosaic = false,
    frame,
    drag,
    next
  const picture = new Image()
  picture.decoding = 'async'
  picture.onload = () => {
    if (usingMosaic) return
    allocate(columns, prices)
    onStill?.(surface)
  }
  picture.src = '/map.jpg'

  // Batch pointer input and view changes. move() calls show() with the actual
  // camera position, so the panorama and footprint update in the same frame.
  function schedule() {
    if (frame !== undefined) return
    frame = requestAnimationFrame(() => {
      if (next) {
        const target = next
        next = undefined
        move(...target)
      }
      frame = undefined
      context.drawImage(surface, 0, 0)
      outline(context, yaw, pitch, fov(aspect()))
    })
  }
  function show(y, p) {
    yaw = y
    pitch = p
    schedule()
  }

  // Only recompose the image and heat when a group changes. Relative cost
  // uses received selection bytes, not the ordinal position of a quality tier.
  function allocate(count, bytes, mosaic) {
    columns = count
    prices = bytes
    const size = width / columns
    const peak = prices ? Math.max(1, ...prices) : 1
    // Copy the first displayed mosaic in each group before the decoder
    // recycles its canvas. A custom recording gets its own overview as well.
    usingMosaic = Boolean(mosaic)
    if (mosaic) cells.drawImage(mosaic, 0, 0, width, height)
    else if (picture.naturalWidth) cells.drawImage(picture, 0, 0, width, height)
    else {
      cells.fillStyle = '#243238'
      cells.fillRect(0, 0, width, height)
    }
    cells.lineWidth = width / 400
    cells.strokeStyle = 'rgba(255,255,255,.42)'
    for (let i = 0; i < (columns * columns) / 2; i++) {
      const x = (i % columns) * size
      const y = Math.floor(i / columns) * size
      const fraction = prices ? prices[i] / peak : 0
      const shade = prices ? 0.64 - 0.4 * Math.sqrt(fraction) : 0.27
      cells.fillStyle = 'rgba(5,15,20,' + shade + ')'
      cells.fillRect(x, y, size, size)
      if (fraction) {
        cells.fillStyle = 'rgba(185,255,52,' + 0.78 * fraction + ')'
        cells.fillRect(x, y, size, size)
      }
      cells.strokeRect(x, y, size, size)
    }
    show(yaw, pitch)
  }

  map.onpointerdown = (e) => {
    if (drag || !e.isPrimary || e.button !== 0) return
    const rect = map.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const longitude = 360 * ((e.clientX - rect.left) / rect.width - 0.5)
    const latitude = 180 * (0.5 - (e.clientY - rect.top) / rect.height)
    const target = longitude + 360 * Math.round((yaw - longitude) / 360)
    const inside = inView(target, latitude, yaw, pitch, fov(aspect()))
    map.setPointerCapture(e.pointerId)
    drag = {
      id: e.pointerId,
      rect,
      x: e.clientX,
      y: e.clientY,
      yaw: inside ? yaw : target,
      pitch: inside ? pitch : latitude,
      tap: [target, clampPitch(latitude)],
      moving: !inside
    }
    if (!inside) {
      next = drag.tap
      schedule()
    }
  }
  function track(e) {
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    if (!drag.moving && dx * dx + dy * dy < 16) return
    drag.moving = true
    next = [
      drag.yaw + (360 * dx) / drag.rect.width,
      clampPitch(drag.pitch - (180 * dy) / drag.rect.height)
    ]
    schedule()
  }
  map.onpointermove = (e) => {
    if (drag?.id === e.pointerId) track(e)
  }
  map.onpointerup = (e) => {
    if (drag?.id !== e.pointerId) return
    track(e)
    if (!drag.moving) {
      next = drag.tap
      schedule()
    }
    drag = null
  }
  map.onpointercancel = map.onlostpointercapture = (e) => {
    if (drag?.id !== e.pointerId) return
    drag = null
    next = undefined
  }
  return { surface, allocate, show }
}
