// A 20 Hz tick contains one Annex B access unit per tile. Every tenth tick
// starts with fresh parameter sets and an IDR, so a lost chain can restart.
const periodMs = 50
const groupTicks = 10
const maxQueue = 10
const slots = 3
// At 20 fps a stalled tile can occupy all three surfaces in 100 ms. Allow a
// little jitter, then replay just the affected decoder's current reference chain.
const repairAfterMs = 130
const retryMs = 180
const maxRepairsWithoutOutput = 2

function check(value, reason) {
  if (!value) throw new Error(reason)
}

export function validateManifest(m) {
  check(
    m?.version === 1 &&
      [4, 8, 10, 16].includes(m.columns) &&
      m.rows === m.columns / 2 &&
      m.tiles === m.columns * m.rows &&
      m.width === 5120 &&
      m.height === 2560 &&
      m.fps === 20 &&
      m.groups === 20 &&
      m.framesPerGroup === groupTicks,
    'Incompatible panorama layout.'
  )
  check(
    Array.isArray(m.levels) &&
      m.levels.length === 7 &&
      m.levels.every(
        ({ edge, codedEdge, level }) =>
          Number.isInteger(edge) &&
          edge >= 64 &&
          edge <= m.width / m.columns &&
          edge % 2 === 0 &&
          codedEdge === Math.ceil(edge / 8) * 8 &&
          [30, 60, 63, 90, 93, 120].includes(level)
      ),
    'Unsupported HEVC rendition sizes.'
  )
  return m
}

function config(codec, { codedEdge, level }) {
  // No description means Annex B. Cropped pictures can have padded coded edges.
  return {
    codec: codec + '.1.6.L' + level + '.90',
    codedWidth: codedEdge,
    codedHeight: codedEdge,
    optimizeForLatency: true
  }
}

export async function supportedCodec(levels) {
  check(
    globalThis.isSecureContext &&
      globalThis.VideoDecoder?.isConfigSupported &&
      globalThis.EncodedVideoChunk,
    'HEVC decoding needs WebCodecs on localhost or HTTPS. You can still test transport.'
  )
  let timer
  try {
    const unique = [...new Map(levels.map((level) => [level.edge, level])).values()]
    const probe = async () => {
      for (const codec of ['hvc1', 'hev1']) {
        const results = await Promise.all(
          unique.map(async (level) => {
            try {
              return (await VideoDecoder.isConfigSupported(config(codec, level))).supported
            } catch {
              return false
            }
          })
        )
        if (results.every(Boolean)) return codec
      }
      throw Error(
        'This browser declined one or more HEVC sizes. Try a device with HEVC support or test transport.'
      )
    }
    return await Promise.race([
      probe(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('HEVC support check timed out.')), 4000)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// The transport has removed the four-byte control prefix. Descriptors store
// tier in the high byte and length in the low 24 bits, little endian.
export function splitPacket(payload, selected, tiles) {
  const start = tiles * 4
  check(
    payload instanceof Uint8Array &&
      payload.length >= start &&
      payload.length <= 524288 &&
      typeof selected === 'string' &&
      selected.length === tiles &&
      !/[^0-6]/.test(selected),
    'Invalid tile table.'
  )
  const view = new DataView(payload.buffer, payload.byteOffset, start)
  const ends = new Uint32Array(tiles)
  let offset = start
  for (let i = 0; i < tiles; i++) {
    const word = view.getUint32(i * 4, true),
      length = word & 0xffffff
    check(
      word >>> 24 === Number(selected[i]) && length >= 7 && offset + length <= payload.length,
      'Invalid tile descriptor.'
    )
    check(
      payload[offset] === 0 &&
        payload[offset + 1] === 0 &&
        payload[offset + 2] === 0 &&
        payload[offset + 3] === 1 &&
        payload[offset + 4] === 70,
      'Missing HEVC access unit delimiter.'
    )
    offset += length
    ends[i] = offset
  }
  check(offset === payload.length, 'Unexpected data after last tile.')
  return ends
}

/** The output mosaic is reusable. Upload it synchronously inside onFrame. */
export function createReceiver({
  manifest,
  codec,
  onFrame,
  onError,
  signal,
  width = 2560,
  delay = 235,
  now = () => performance.now()
}) {
  const { columns, tiles, levels } = validateManifest(manifest)
  check(['hvc1', 'hev1'].includes(codec), 'Unsupported HEVC sample entry.')
  check([1280, 2560].includes(width), 'Unsupported mosaic size.')
  check(Number.isInteger(delay) && delay >= 0 && delay <= 500, 'Invalid playout delay.')
  signal?.throwIfAborted()
  const side = width / columns
  const free = [],
    canvases = [],
    decoders = [],
    queue = [],
    pending = new Map()
  const configured = new Uint16Array(tiles),
    attempts = new Uint8Array(tiles),
    nextRepair = new Float64Array(tiles),
    broken = new Set()
  const maxAge = Math.max(450, delay + 150),
    release = Math.max(0, delay - 115)
  const stats = {
    submitted: 0,
    drawn: 0,
    skipped: 0,
    outputs: 0,
    closed: 0,
    created: 0,
    resizes: 0,
    repairs: 0,
    incomplete: 0
  }
  let timer,
    ended = false,
    running = false,
    origin = null,
    last = null,
    selection = null,
    drawnAt = null,
    needKey = true,
    retired = -1,
    chain = null

  function closeDecoder(index) {
    const d = decoders[index]
    if (!d) return
    decoders[index] = null
    configured[index] = 0
    if (d.state !== 'closed') d.close()
    stats.closed++
  }

  function stop() {
    if (ended) return
    ended = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    for (let i = 0; i < decoders.length; i++) closeDecoder(i)
    chain = null
    broken.clear()
    for (const c of canvases) {
      c.removeEventListener('contextlost', lost)
      c.width = c.height = 0
    }
    pending.clear()
    canvases.length = decoders.length = queue.length = free.length = 0
  }
  function fail(error) {
    if (ended) return
    stop()
    onError(error)
  }
  function lost() {
    fail(Error('The browser released a video surface. Retry at smaller mosaic size.'))
  }

  function output(index, decoder, frame) {
    try {
      // Late callbacks from a retired row or replaced decoder must never write
      // into a canvas that has since been assigned to another timestamp.
      if (ended || decoders[index] !== decoder || frame.timestamp <= retired) return
      const row = pending.get(frame.timestamp)
      check(row, 'Unexpected HEVC timestamp.')
      if (row.seen[index]) return
      const expected = levels[row.selected[index]].edge
      check(
        frame.displayWidth === expected && frame.displayHeight === expected,
        'Unexpected decoded tile size.'
      )
      row.ctx.drawImage(
        frame,
        (index % columns) * side,
        Math.floor(index / columns) * side,
        side,
        side
      )
      attempts[index] = 0
      nextRepair[index] = 0
      row.seen[index] = 1
      stats.outputs++
      if (++row.count === tiles) service()
    } catch (error) {
      fail(error)
    } finally {
      frame.close()
    }
  }

  function decodeTile(index, packet) {
    const { selected, key, payload, ends, timestamp } = packet
    const tier = levels[selected[index]]
    let decoder = decoders[index]
    if (!decoder) {
      check(key, 'Decoder recovery requires a keyframe.')
      decoder = new VideoDecoder({
        output: (frame) => output(index, decoder, frame),
        error: () => {
          if (ended || decoders[index] !== decoder) return
          closeDecoder(index)
          broken.add(index)
          service()
        }
      })
      decoders[index] = decoder
      stats.created++
    }
    if (configured[index] !== tier.edge) {
      check(key, 'Tile size changed without an IDR.')
      decoder.configure(config(codec, tier))
      if (configured[index]) stats.resizes++
      configured[index] = tier.edge
    }
    const offset = index ? ends[index - 1] : tiles * 4
    decoder.decode(
      new EncodedVideoChunk({
        type: key ? 'key' : 'delta',
        timestamp,
        duration: periodMs * 1000,
        data: payload.subarray(offset, ends[index])
      })
    )
  }

  function submit(packet) {
    const { k, selected, key, due, transportStats, group, fallback } = packet
    origin ??= k
    const timestamp = (k - origin) * periodMs * 1000
    // Share compressed packets between pending rows. A chain starts at an
    // independently decodable frame and holds at most ten submitted packets.
    if (key) chain = []
    chain.push({ ...packet, timestamp })
    const row = {
      k,
      selected,
      group,
      cap: packet.cap,
      fallback,
      transportStats,
      due,
      chain,
      ctx: free.pop(),
      seen: new Uint8Array(tiles),
      count: 0,
      start: now()
    }
    pending.set(timestamp, row)
    stats.submitted++
    for (let i = 0; i < tiles && !ended; i++) {
      if (!broken.has(i)) decodeTile(i, chain.at(-1))
    }
  }

  function repair(index, time) {
    check(
      attempts[index] < maxRepairsWithoutOutput,
      'HEVC tile ' + (index + 1) + ' did not recover. Try the 1280 × 640 mosaic and play again.'
    )
    attempts[index]++
    stats.repairs++
    nextRepair[index] = time + retryMs
    closeDecoder(index)
    broken.delete(index)
    // Rebuild references from the IDR, even if that frame was already drawn.
    // Only rows still missing this tile can consume the replayed output.
    const chains = new Set()
    for (const row of pending.values()) {
      if (!row.seen[index]) chains.add(row.chain)
    }
    for (const packets of chains) {
      for (const packet of packets) decodeTile(index, packet)
    }
  }

  function retire(stamp, row) {
    retired = stamp
    pending.delete(stamp)
    free.push(row.ctx)
  }

  // Dropping compressed data invalidates all deltas up to the next IDR.
  // A decoded frame can be skipped without disturbing decoder references.
  function discardChain() {
    do {
      queue.shift()
      stats.skipped++
    } while (queue.length && !queue[0].key)
    if (!queue.length) needKey = true
  }

  function service() {
    if (ended || running) return
    running = true
    clearTimeout(timer)
    try {
      const time = now()
      let wake = Infinity
      while (pending.size) {
        const it = pending.entries()
        const [stamp, row] = it.next().value
        if (row.count < tiles) {
          const later = [...it].map(([, next]) => next)
          // A later complete frame proves that the chain is progressing. Never
          // let one missing callback hold newer frames or mix their pixels.
          const ready = later.find((next) => next.count === tiles)
          if (ready && time >= row.due + delay) {
            retire(stamp, row)
            stats.skipped++
            stats.incomplete++
            continue
          }
          if (ready) {
            wake = row.due + delay
            break
          }
          // A later output for the missing tile also proves that replacing
          // that particular decoder would be pointless.
          let advanced = true
          for (let i = 0; i < tiles; i++) {
            if (row.seen[i] || later.some((next) => next.seen[i])) continue
            advanced = false
            const deadline = Math.max(
              nextRepair[i],
              broken.has(i) ? time : row.start + repairAfterMs
            )
            if (time >= deadline) repair(i, time)
            wake = Math.min(wake, nextRepair[i] > time ? nextRepair[i] : deadline)
          }
          if (advanced) {
            if (time < row.due + delay) {
              wake = row.due + delay
              break
            }
            retire(stamp, row)
            stats.skipped++
            stats.incomplete++
            continue
          }
          break
        }
        const age = time - row.due
        const following = it.next().value?.[1]
        const expired =
          age > maxAge || (following?.count === tiles && time - following.due >= delay)
        const target = Math.max(row.due + delay, (drawnAt ?? -Infinity) + 25)
        if (!expired && time < target) {
          wake = target
          break
        }
        retire(stamp, row)
        if (expired) {
          stats.skipped++
          continue
        }
        drawnAt = time
        stats.drawn++
        onFrame(row.ctx.canvas, row)
        if (ended) return
      }
      while (queue.length) {
        if (time - queue[0].due > maxAge) {
          discardChain()
          continue
        }
        if (!free.length) break
        const target = queue[0].due + release
        if (target > time) {
          wake = Math.min(wake, target)
          break
        }
        submit(queue.shift())
        if (ended) return
        wake = Math.min(wake, time + repairAfterMs)
      }
      if (Number.isFinite(wake)) timer = setTimeout(service, Math.max(1, wake - now()))
    } catch (error) {
      fail(error)
    } finally {
      running = false
    }
  }

  function push(packet) {
    if (ended) return
    try {
      const { k, key, due, payload, selected } = packet
      check(
        Number.isSafeInteger(k) &&
          k >= 0 &&
          Number.isFinite(due) &&
          due - now() < 2000 &&
          key === (k % groupTicks === 0),
        'Invalid frame timeline.'
      )
      if (last !== null) {
        check(k > last, 'Duplicate or backwards frame.')
        if (k !== last + 1) needKey = true
      }
      last = k
      if (needKey && !key) {
        stats.skipped++
        return
      }
      check(key || selection === selected, 'Rendition changed between keyframes.')
      const ends = splitPacket(payload, selected, tiles)
      selection = selected
      needKey = false
      queue.push({ ...packet, ends, payload: new Uint8Array(payload) })
      if (queue.length > maxQueue) discardChain()
      service()
    } catch (error) {
      fail(error)
    }
  }
  try {
    for (let i = 0; i < slots; i++) {
      const c = document.createElement('canvas')
      c.width = width
      c.height = width / 2
      canvases.push(c)
      const ctx = c.getContext('2d', { alpha: false })
      check(ctx, 'Cannot create a video surface.')
      c.addEventListener('contextlost', lost)
      free.push(ctx)
    }
    signal?.addEventListener('abort', stop, { once: true })
    return { push, stop, stats }
  } catch (error) {
    stop()
    throw error
  }
}
