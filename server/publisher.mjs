import { Clock, Connection, Origin, Path, Time } from '@moq/net'
import { pack, price, profiles } from './media.mjs'
import { fallback } from './fallback.mjs'

export const version = 'moq-lite-07'
const sessionMs = 120000
const groupMs = 500
const tickMs = 50
const encode = new TextEncoder()

function announceMetadata(broadcast, manifest, options, cleanup) {
  const catalog = {
    ...options,
    format: 1,
    levels: manifest.levels.map((level) => level.edge + 'q' + level.qp),
    tiles: manifest.tiles,
    cols: manifest.columns,
    rows: manifest.rows,
    gop: manifest.framesPerGroup,
    fps: manifest.fps,
    frames: manifest.groups * manifest.framesPerGroup,
    clock: 'same-session',
    sessionMs
  }
  const timestamp = Time.Timestamp.unscaled(0)
  const metadata = broadcast.createTrack('pvwba.json', { priority: 120 })
  metadata.appendGroup({ payload: encode.encode(JSON.stringify(catalog)), timestamp }).finish()

  // Each probe uses its own track. Re-reading a cached timestamp would bias
  // the player's one-way age estimate.
  for (let i = 0; i < 54; i++) {
    const clock = broadcast.createTrack('clock-' + i, { priority: 125 })
    let sent = false
    cleanup.push(
      clock.demand().wanted.watch((wanted) => {
        if (!wanted || sent) return
        sent = true
        clock.appendGroup({ payload: encode.encode(String(Date.now())), timestamp }).finish()
      })
    )
  }
}

// A single optional suffix selects a known profile in half-Mb/s units.
// With no suffix this is a fixed-budget request at the handshake cap.
// All prices and limits come from this publisher, never from the viewer.
export function decodeSelection(data, group, media, allowed, initialCap) {
  const { tiles, groups } = media.manifest
  const end = 8 + tiles
  if (
    (data.length !== end && data.length !== end + 1) ||
    !data.subarray(8, end).every((tier) => tier < 7) ||
    new DataView(data.buffer, data.byteOffset, data.byteLength).getFloat64(0) !== group
  ) {
    throw new Error('Invalid selection')
  }
  const profile = allowed.get(data.length === end ? initialCap : data[end] / 2)
  if (!profile) throw new Error('Unsupported control budget')
  const selection = data.subarray(8, end).join('')
  if (price(selection, media.prices[group % groups]) > profile.limit) {
    throw new Error('Selection exceeds budget')
  }
  return { selection, profile }
}

// One session owns one control timeline, one set of fallback priorities and
// one outgoing broadcast. Only the startup-verified media is shared.
export async function publish({ transport, url, options, media }) {
  const allowed = profiles(media, options.reserve)
  let applied = allowed.get(options.cap)
  if (!applied || applied.limit !== options.limit) throw new Error('Invalid initial budget')
  const origin = new Origin.Producer()
  const route = origin.route(Path.from('pvwba/v1'), { hidden: true })
  const scale = Time.Timescale(20)
  const track = route.broadcast.createTrack('base', {
    timescale: scale,
    priority: 110,
    maxAge: Clock.Duration.millis(650)
  })
  const { tiles, groups } = media.manifest
  const cleanup = []
  const started = Date.now()
  let session, commands, reader, timer, nextTick, pending, previous, choice, handle
  let closed = false
  let wanted = false
  let lastInput = 0
  let latestGroup = -1

  function stop() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    if (session) session.abort()
    else transport.close()
  }

  function beginGroup(group) {
    if (pending?.group === group) {
      // Commit the budget and rendition together at this IDR. An absent or
      // late request leaves the last applied profile in force for fallback.
      applied = pending.profile
      previous = pending
      choice = previous
    } else choice = fallback(group, previous, media, applied)
    if (pending && pending.group <= group) pending = undefined
    if (price(choice.selection, media.prices[group % groups]) > applied.limit) {
      throw new Error('Publisher choice exceeds budget')
    }
  }

  function schedule() {
    clearTimeout(timer)
    if (closed || !wanted || nextTick === undefined) return
    timer = setTimeout(
      () => {
        try {
          while (!closed && wanted && nextTick * tickMs <= Date.now()) {
            const lateness = Date.now() - nextTick * tickMs
            if (lateness > 1000 || Date.now() - lastInput > 5000) return stop()
            const group = Math.floor(nextTick / 10)
            const tick = nextTick % 10
            if (tick === 0) beginGroup(group)
            const capCode = applied.cap === options.cap ? 0 : applied.cap * 2
            const payload = pack(media.banks[group % groups], choice, tick, lateness, capCode)
            const frame = { payload, timestamp: new Time.Timestamp(nextTick, scale) }
            if (tick === 0) handle = track.appendGroup(frame)
            else handle.writeFrame(frame)
            nextTick++
            if (tick === 9) handle.finishAt(BigInt(nextTick))
          }
          schedule()
        } catch {
          stop()
        }
      },
      Math.max(1, nextTick * tickMs - Date.now())
    )
  }

  async function readControls() {
    while (!closed) {
      const frame = await reader.readFrame()
      if (closed || !frame) return stop()
      const now = Date.now()
      const group = Number(frame.group)
      const data = frame.payload
      if (
        !Number.isSafeInteger(group) ||
        group <= latestGroup ||
        frame.frame !== 0 ||
        frame.timestamp.scale !== 2 ||
        frame.timestamp.value !== group
      ) {
        throw new Error('Invalid selection timeline')
      }
      latestGroup = group
      // A one-byte marker arms the next group even if its first choice is late.
      if (nextTick === undefined && data.length === 1 && data[0] === 1) {
        const lead = (group + 1) * groupMs - now
        if (lead > 850 || lead < -500) throw new Error('Invalid activation time')
        lastInput = now
        nextTick = Math.max(group + 1, Math.floor(now / groupMs) + 1) * 10
        schedule()
        continue
      }
      const { selection, profile } = decodeSelection(data, group, media, allowed, options.cap)
      const lead = group * groupMs - now
      if (lead > groupMs || lead < -5000) throw new Error('Out of range control')
      if (lead > 250) continue
      // A missed deadline does not mean the viewer went silent. Count only
      // validated progress on an armed stream, no later than its group time.
      // Draining a stale backlog cannot extend the idle window from receipt.
      if (lead <= 0) {
        if (nextTick !== undefined) lastInput = Math.max(lastInput, group * groupMs)
        continue
      }
      pending = { group, selection, lead, status: 0, profile }
      lastInput = now
      if (nextTick === undefined) {
        nextTick = group * 10
        schedule()
      }
    }
  }

  const watchdog = setInterval(() => {
    const now = Date.now()
    if (now - started >= sessionMs || (lastInput ? now - lastInput > 5000 : now - started > 12000))
      stop()
  }, 500)
  try {
    cleanup.push(
      track.demand().wanted.watch((active) => {
        if (wanted && !active) return stop()
        wanted = active
        schedule()
      })
    )
    announceMetadata(
      route.broadcast,
      media.manifest,
      { ...options, profiles: [...allowed.values()] },
      cleanup
    )
    route.announce()
    session = await Connection.accept({
      transport,
      url,
      versions: [version],
      publish: origin.consume(),
      timeout: Clock.Duration.secs(6)
    })
    commands = session.consumeBroadcast('pvwba/selection')
    reader = commands
      .track('cells' + tiles)
      .subscribe()
      .ordered()
    readControls().catch(stop)
    await session.closed
  } finally {
    closed = true
    clearInterval(watchdog)
    clearTimeout(timer)
    for (const release of cleanup) release()
    reader?.close()
    commands?.close()
    origin.close()
    transport.close()
  }
}
