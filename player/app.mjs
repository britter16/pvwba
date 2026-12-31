import { History, geometry } from '../js/selector.mjs'
import { fov, viewer } from '../js/panorama.mjs'
import { createTileMap } from './tile-map.mjs'
import { connectPVWBA } from './client.mjs'
import { createReceiver, supportedCodec, validateManifest } from './receiver.mjs'
import { Run } from './metrics.mjs'

const get = (id) => document.getElementById(id)
const text = (id, value) => {
  get(id).textContent = value
}
const now = () => performance.now()
const poses = new History()
const map = get('map')
const budgets = [...document.querySelectorAll('input[name="budget"]')]
const requested = () => Number(budgets.find((option) => option.checked).value)
function budgetStatus(run) {
  const applied = run?.applied
  let value = ''
  if (applied) value = applied + ' Mb/s active' + (requested() === applied ? '' : ' · switching…')
  if (get('applied').textContent !== value) text('applied', value)
}
for (const option of budgets)
  option.onchange = () => {
    if (!active?.session) return
    active.session.setBudget(requested())
    budgetStatus(active)
  }
const renderer = viewer(get('screen'))
const screen = renderer.canvas
const aspect = () => screen.clientWidth / Math.max(1, screen.clientHeight)
let yaw = 0,
  pitch = -7,
  drag,
  active,
  saved,
  columns = 8,
  textureReady = false

function message(value, error = false) {
  text('status', value)
  get('status').dataset.error = String(error)
}
function draw(source) {
  if (source) textureReady = true
  if (textureReady) renderer.draw(source, yaw, pitch, get('grid').checked, columns)
}
const { surface, allocate, show } = createTileMap(map, {
  move,
  aspect,
  onStill(source) {
    if (!active && !saved) draw(source)
  }
})
function move(y, p) {
  yaw = y
  pitch = Math.min(84, Math.max(-84, p))
  poses.add(now(), yaw, pitch)
  text('heading', (((Math.round(yaw) % 360) + 360) % 360) + '° / ' + Math.round(pitch) + '°')
  draw()
  show(yaw, pitch)
}
screen.onpointerdown = (e) => {
  if (drag || !e.isPrimary || e.button !== 0) return
  screen.setPointerCapture(e.pointerId)
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, yaw, pitch }
}
screen.onpointerup =
  screen.onpointercancel =
  screen.onlostpointercapture =
    (e) => {
      if (drag?.id === e.pointerId) drag = null
    }
screen.onpointermove = (e) => {
  if (drag?.id !== e.pointerId) return
  const [x, y] = fov(aspect())
  move(
    drag.yaw - (120 * Math.atan(x) * (e.clientX - drag.x)) / screen.clientWidth,
    drag.pitch + (120 * Math.atan(y) * (e.clientY - drag.y)) / screen.clientHeight
  )
}
screen.onkeydown = map.onkeydown = (e) => {
  const delta = {
    ArrowLeft: [-8, 0],
    ArrowRight: [8, 0],
    ArrowUp: [0, 8],
    ArrowDown: [0, -8],
    Home: [-yaw, -7 - pitch]
  }[e.key]
  if (delta) {
    e.preventDefault()
    move(yaw + delta[0], pitch + delta[1])
  }
}
get('grid').onchange = () => draw()
get('reset').onclick = () => move(0, -7)
window.addEventListener('resize', () => {
  draw()
  show(yaw, pitch)
})

function update(run) {
  const snapshot = run.metrics.snapshot(now(), run.receiver)
  const label = (value, unit, digits = 0) =>
    value === null ? '—' : value.toFixed(digits) + ' ' + unit
  text('rate', label(snapshot.mediaMbps, 'Mb/s', 2))
  text('fps', label(snapshot.fps, 'fps', 1))
  text('arrival', label(snapshot.p95ArrivalMs, 'ms'))
  text('age', label(snapshot.p95DrawMs, 'ms'))
  text('join', label(snapshot.firstDrawMs, 'ms'))
  text(
    'confirmed',
    snapshot.measuredTicks ? snapshot.confirmed + ' / ' + snapshot.measuredTicks : '—'
  )
  text('fallback', snapshot.groups ? snapshot.fallback + ' / ' + snapshot.groups : '—')
  text('missing', snapshot.packets ? String(snapshot.missing) : '—')
  get('save').disabled = !snapshot.packets
  return snapshot
}
function controls(running) {
  for (const id of ['play', 'monitor', 'settings']) get(id).disabled = running
  get('stop').disabled = !running
  // The catalog identifies profiles that fit this grid and reserve.
  for (const option of budgets) option.disabled = running
  if (!running) budgetStatus()
}
function stop(reason = 'Playback stopped.', failed = false) {
  if (!active) return
  const run = active
  active = null
  clearInterval(run.timer)
  run.abort.abort()
  run.session?.close()
  run.receiver?.stop()
  if (run.metrics) saved = { ...update(run), reason }
  controls(false)
  if (!run.started)
    text(
      'prompt',
      failed ? 'Unable to start. See details below.' : 'Start playback to view the panorama'
    )
  text('mode', failed ? 'Unavailable' : 'Stopped')
  message(reason, failed)
}
async function media(path, signal) {
  const response = await fetch('/media/' + path, { signal, cache: 'no-store' })
  if (!response.ok) throw Error('Cannot load ' + path + ' (HTTP ' + response.status + ').')
  return response
}
async function start(transportOnly) {
  if (active) return
  const run = (active = { abort: new AbortController(), start: now() })
  const { signal } = run.abort
  const fail = (e) => {
    if (active === run) stop(e.message || String(e), true)
  }
  saved = null
  controls(true)
  get('save').disabled = true
  text('mode', 'Connecting')
  text('selection', '')
  text(
    'prompt',
    transportOnly ? 'Waiting for received selections' : 'Waiting for the first complete frame'
  )
  get('prompt').hidden = false
  message('Loading media configuration…')
  for (const id of ['rate', 'fps', 'arrival', 'age', 'confirmed', 'fallback', 'missing', 'join'])
    text(id, '—')
  const deadline = setTimeout(
    () => fail(Error('Startup timed out. Check the publisher and retry.')),
    18000
  )
  signal.addEventListener('abort', () => clearTimeout(deadline), { once: true })
  try {
    const [manifestResponse, guideResponse] = await Promise.all([
      media('manifest.json', signal),
      media('guide.bin', signal)
    ])
    const manifest = validateManifest(await manifestResponse.json())
    const data = await guideResponse.arrayBuffer()
    signal.throwIfAborted()
    columns = manifest.columns
    const { tiles, levels } = manifest
    const { readGuide, allocator } = geometry(columns)
    const guide = readGuide(data)
    const choose = allocator(guide)
    const options = {
      transportOnly,
      tiles,
      columns,
      cap: requested(),
      delay: +get('delay').value,
      width: +get('width').value,
      reserve: get('reserve').checked ? 0.18 : 0
    }
    run.metrics = new Run(options, run.start)
    text('layout', columns + ' × ' + manifest.rows + ' tiles')
    allocate(columns)
    draw(surface)
    function delivered(packet, mosaic) {
      if (run.group === packet.group) return
      run.group = packet.group
      run.applied = packet.cap
      budgetStatus(run)
      const prices = guide.prices[packet.group % manifest.groups]
      allocate(
        columns,
        Array.from(packet.selected, (tier, i) => prices[i * 7 + Number(tier)]),
        mosaic
      )
      text('selection', packet.fallback ? 'Fallback' : 'Selected')
      if (transportOnly) draw(surface)
      if (!run.started) {
        run.started = true
        get('prompt').hidden = true
        text('mode', transportOnly ? 'Transport only' : 'HEVC · ' + tiles + ' tiles')
        message(
          transportOnly
            ? 'Showing received tile costs. No video is being decoded.'
            : 'Decoding ' + tiles + ' HEVC tiles. Drag the view or white outline to turn.'
        )
      }
    }
    if (!transportOnly) {
      message('Checking WebCodecs support for ' + tiles + ' HEVC tiles…')
      const codec = await supportedCodec(levels)
      signal.throwIfAborted()
      run.receiver = createReceiver({
        ...options,
        manifest,
        codec,
        signal,
        onError: fail,
        onFrame(canvas, row) {
          if (active !== run) return
          draw(canvas)
          run.metrics.draw(row, now())
          delivered(row, canvas)
        }
      })
    }
    message('Connecting to the MoQ publisher…')
    run.session = await connectPVWBA({
      ...options,
      signal,
      onError: fail,
      onCatalog(catalog) {
        if (
          !Array.isArray(catalog.levels) ||
          catalog.levels.length !== levels.length ||
          catalog.levels.some((name, i) => name !== levels[i].edge + 'q' + levels[i].qp)
        ) {
          throw Error('The publisher and local manifest disagree on the HEVC tiers.')
        }
      },
      onSelect({ g, limit }) {
        const t = now()
        poses.add(t, yaw, pitch)
        return choose(poses.at(t), g, limit, aspect())
      },
      onFrame(packet) {
        if (active !== run) return
        run.metrics.packet(packet, now())
        if (transportOnly) delivered(packet)
        else run.receiver.push(packet)
      }
    })
    if (active !== run) {
      run.session.close()
      return
    }
    const profiles = run.session.catalog.profiles ?? [run.session.catalog]
    for (const option of budgets) {
      option.disabled = !profiles.some((profile) => profile.cap === Number(option.value))
    }
    clearTimeout(deadline)
    run.timer = setInterval(() => update(run), 500)
  } catch (error) {
    fail(error)
  }
}
get('play').onclick = () => start(false)
get('monitor').onclick = () => start(true)
get('stop').onclick = () => stop()
get('save').onclick = () => {
  const snapshot = active ? update(active) : saved
  if (!snapshot) return
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' })
  )
  link.download = 'pvwba-session.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop('Stopped while the tab was hidden.')
})
window.addEventListener('pagehide', () => stop())
screen.addEventListener('webglcontextlost', () =>
  stop('Graphics context lost. Restart playback after recovery.', true)
)
allocate(columns)
draw(surface)
move(yaw, pitch)
