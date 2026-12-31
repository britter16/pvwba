// Browser ESM entry. Bundle @moq/net locally, never load remote code.
import { Connection, Origin, Path, Time, Clock } from '@moq/net'

const decoder = new TextDecoder()
const supportedCaps = [1.5, 2, 3, 5, 10]

export function inspect(payload, tiles = 32, initialCap) {
  if (payload.length < 4 * (1 + tiles)) throw Error('Short HEVC packet')
  const view = new DataView(payload.buffer, payload.byteOffset, payload.length)
  let selected = '',
    size = 4 * tiles
  for (let i = 0; i < tiles; i++) {
    const desc = view.getUint32(4 + 4 * i, true),
      n = desc & 0xffffff,
      tier = desc >>> 24
    if (n < 7 || tier > 6) throw Error('Invalid HEVC packet')
    selected += tier
    size += n
  }
  const status = payload[0] & 3
  const code = payload[0] >>> 2
  if (
    payload.length !== size + 4 ||
    status > 2 ||
    (code && !supportedCaps.includes(code / 2)) ||
    payload[1] > 250 ||
    !!status === !!payload[1]
  )
    throw Error('Invalid bundle header')
  return {
    selected,
    lead: payload[1],
    status,
    cap: code ? code / 2 : initialCap,
    publishMs: view.getUint16(2, true)
  }
}

export async function connectPVWBA({
  url = new URL('/moq-live', location.href),
  cap = 2,
  reserve = 0,
  columns = 8,
  signal,
  onSelect,
  onFrame,
  onError,
  onCatalog
} = {}) {
  if (
    !supportedCaps.includes(cap) ||
    !(Number.isFinite(reserve) && reserve >= 0 && reserve <= 0.25)
  )
    throw Error('Unsupported media profile')
  if (typeof onFrame !== 'function' || (onSelect !== undefined && typeof onSelect !== 'function'))
    throw Error('Invalid media callback')
  signal?.throwIfAborted()
  const endpoint = new URL(url, globalThis.location?.href)
  endpoint.searchParams.set('cap', String(cap))
  endpoint.searchParams.set('reserve', String(reserve))
  if (![4, 8, 10, 16].includes(columns)) throw Error('Unsupported grid width')
  const tiles = (columns * columns) / 2
  const origin = new Origin.Producer()
  const route = origin.route(Path.from('pvwba/selection'), { hidden: true })
  const scale = Time.Timescale(2)
  const track = route.broadcast.createTrack('cells' + tiles, {
    timescale: scale,
    priority: 120,
    maxAge: Clock.Duration.millis(650)
  })
  route.announce()
  const open = new Set()
  const limits = new Map()
  let targetCap = cap
  let session,
    broadcast,
    closed = false,
    timer,
    resync,
    watchdog,
    lastSent = -1,
    catalog,
    sequence = 0
  let samples = [],
    sample,
    count = 0,
    lastArrival = performance.now(),
    accepted = 0,
    fallback = 0,
    skipped = 0
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    clearTimeout(resync)
    clearInterval(watchdog)
    signal?.removeEventListener('abort', close)
    for (const reader of open) reader.close()
    open.clear()
    broadcast?.close()
    session?.abort()
    origin.close()
  }
  function fail(e) {
    if (closed) return
    close()
    onError?.(e instanceof Error ? e : new Error('Playback ended'))
  }
  async function one(name) {
    const reader = broadcast.track(name).subscribe().ordered()
    open.add(reader)
    const limit = setTimeout(() => reader.close(), 3000)
    try {
      const f = await reader.readFrame()
      if (!f || closed) throw Error('Missing media metadata')
      return decoder.decode(f.payload)
    } finally {
      clearTimeout(limit)
      open.delete(reader)
      reader.close()
    }
  }
  async function probe() {
    const start = performance.now()
    const server = Number(await one('clock-' + sequence++)),
      end = performance.now()
    if (!Number.isSafeInteger(server) || server <= 0) throw Error('Invalid publisher clock')
    // Timestamp was taken between start and end on this same MoQ session.
    // Choose the shortest recent RTT. Stable clocks are assumed between probes.
    samples = samples.filter((s) => end - s.end <= 60000)
    samples.push({ end, rtt: end - start, offset: server - (start + end) / 2 })
    sample = samples.reduce((a, b) => (a.rtt < b.rtt ? a : b))
    count++
  }
  function stats() {
    const age = performance.now() - sample.end
    return {
      rttMs: sample.rtt,
      offsetMs: sample.offset,
      clockSamples: count,
      clockAgeMs: age,
      uncertaintyMs: sample.rtt / 2 + 1,
      clockReliable: sample.rtt <= 250 && age <= 60000,
      accepted,
      fallback,
      skipped
    }
  }
  function refresh() {
    if (closed || sequence >= 54) return
    resync = setTimeout(async () => {
      try {
        await probe()
      } catch {
        /* Keep the previous sample and report its age. */
      }
      refresh()
    }, 12000)
  }
  // Changes affect the next unsent choice. A group already planned or
  // published keeps its original selection and rate.
  function setBudget(value) {
    if (closed) throw Error('Session closed')
    if (!limits.has(value)) throw Error('Unsupported media profile')
    targetCap = value
    return value
  }
  function send(group, selected, requested = targetCap) {
    if (closed) return false
    if (
      !Number.isSafeInteger(group) ||
      group <= lastSent ||
      typeof selected !== 'string' ||
      selected.length !== tiles ||
      /[^0-6]/.test(selected)
    )
      throw Error('Invalid selection')
    if (!limits.has(requested)) throw Error('Unsupported media profile')
    const payload = new Uint8Array(8 + tiles + Number(requested !== cap))
    new DataView(payload.buffer).setFloat64(0, group)
    payload.set(Array.from(selected, Number), 8)
    if (requested !== cap) payload[8 + tiles] = 2 * requested
    track
      .appendGroup({ timestamp: new Time.Timestamp(group, scale), payload })
      .finishAt(BigInt(group + 1))
    lastSent = group
    return true
  }
  function plan(group) {
    if (closed || !onSelect) return
    const serverNow = performance.now() + sample.offset
    group = Math.max(group, Math.floor(serverNow / 500) + 1)
    timer = setTimeout(
      () => {
        if (closed) return
        try {
          const lead = group * 500 - sample.offset - performance.now()
          if (lead > 210) return plan(group)
          if (lead > 0 && group > lastSent) {
            const requested = targetCap
            const selected = onSelect({
              group,
              g: group % 20,
              cap: requested,
              reserve,
              limit: limits.get(requested)
            })
            if (selected != null) send(group, selected, requested)
          }
          plan(group + 1)
        } catch (e) {
          fail(e)
        }
      },
      Math.max(0, group * 500 - serverNow - 185)
    )
  }
  async function receive(reader) {
    let last = -1,
      choice = '',
      applied,
      valid = false
    while (!closed) {
      const f = await reader.readFrame()
      if (closed) return
      if (!f) throw Error('Media stream ended')
      const k = f.timestamp.value,
        key = f.frame === 0,
        group = Math.floor(k / 10)
      if (
        !Number.isSafeInteger(k) ||
        k <= last ||
        f.timestamp.scale !== 20 ||
        k !== Number(f.group) + f.frame ||
        f.frame !== k % 10
      )
        throw Error('Invalid media timeline')
      if (last >= 0 && k !== last + 1) {
        valid = false
        skipped += k - last - 1
      }
      last = k
      if (!key && !valid) {
        skipped++
        continue
      }
      const { selected, lead, status, cap: actual, publishMs } = inspect(f.payload, tiles, cap)
      if (!limits.has(actual)) throw Error('Unadvertised media profile')
      if (key) {
        valid = true
        applied = actual
        choice = selected
        if (status) fallback++
        else accepted++
      } else if (choice !== selected || applied !== actual)
        throw Error('HEVC tier or budget change between keyframes')
      lastArrival = performance.now()
      const due = k * 50 - sample.offset
      onFrame({
        k,
        group,
        key,
        cap: actual,
        payload: f.payload.subarray(4),
        selected,
        lead,
        fallback: !!status,
        emergency: status === 2,
        due,
        publishMs,
        transportStats: { ...stats(), lead, publishMs }
      })
    }
  }
  try {
    session = await Connection.connect({
      url: endpoint,
      versions: ['moq-lite-07'],
      signal,
      publish: origin.consume(),
      webtransport: { enabled: false },
      websocket: { enabled: true },
      timeout: Clock.Duration.secs(8)
    })
    signal?.addEventListener('abort', close, { once: true })
    signal?.throwIfAborted()
    if (session.version !== 'moq-lite-07' || session.transport !== 'websocket')
      throw Error('Unexpected MoQ session')
    broadcast = session.consumeBroadcast('pvwba/v1')
    const [meta] = await Promise.all([one('pvwba.json'), probe()])
    catalog = JSON.parse(meta)
    if (
      catalog.format !== 1 ||
      catalog.cols !== columns ||
      catalog.rows !== columns / 2 ||
      catalog.tiles !== tiles ||
      catalog.frames !== 200 ||
      catalog.gop !== 10 ||
      catalog.fps !== 20 ||
      catalog.clock !== 'same-session' ||
      catalog.cap !== cap ||
      catalog.reserve !== reserve ||
      !Number.isSafeInteger(catalog.limit) ||
      catalog.limit <= 0
    )
      throw Error('Incompatible publisher')
    // Fixed-rate publishers advertise just the initial profile.
    const offered = catalog.profiles === undefined ? [catalog] : catalog.profiles
    if (!Array.isArray(offered) || offered.length > supportedCaps.length)
      throw Error('Invalid profile catalog')
    for (const entry of offered) {
      if (
        !supportedCaps.includes(entry?.cap) ||
        entry.reserve !== reserve ||
        limits.has(entry.cap) ||
        !Number.isSafeInteger(entry.limit) ||
        entry.limit <= 0
      )
        throw Error('Invalid profile catalog')
      limits.set(entry.cap, entry.limit)
    }
    if (limits.get(cap) !== catalog.limit) throw Error('Inconsistent initial budget')
    onCatalog?.(catalog)
    const start = { live: { min: Clock.Duration.ZERO, max: Clock.Duration.millis(650) } }
    const reader = broadcast
      .track('base')
      .subscribe({ ranges: [{ start, priority: 110 }] })
      .ordered()
    open.add(reader)
    await probe()
    if (closed) throw Error('Stopped before first frame')
    if (onSelect) {
      // A one-byte marker on the preceding control epoch arms the first IDR.
      // If the initial solver stalls or misses, a full panorama still starts.
      const first = Math.ceil((performance.now() + sample.offset + 200) / 500)
      const frame = { timestamp: new Time.Timestamp(first - 1, scale), payload: Uint8Array.of(1) }
      track.appendGroup(frame).finishAt(BigInt(first))
      lastSent = first - 1
      plan(first)
    }
    refresh()
    lastArrival = performance.now()
    watchdog = setInterval(() => {
      if (performance.now() - lastArrival > 5500) fail(Error('Media timed out'))
    }, 500)
    receive(reader).catch(fail)
    return { send, setBudget, close, catalog, stats }
  } catch (e) {
    close()
    throw e
  }
}
