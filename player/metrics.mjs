function p95(values) {
  if (!values.length) return null
  const sorted = values.slice().sort((a, b) => a - b)
  return Math.round(sorted[Math.ceil(0.95 * sorted.length) - 1])
}

// Measure media bytes per second of the source timeline, not socket throughput.
// Include source gaps, but do not penalize frames still inside the playout delay.
export class Run {
  constructor(options, start) {
    this.options = options
    this.latestCap = options.cap
    this.capChanges = 0
    this.start = start
    this.arrivals = []
    this.draws = []
    this.bytes = 0
    this.confirmed = 0
    this.fallback = 0
    this.groups = 0
    this.untimed = 0
  }
  packet(packet, now) {
    if (packet.cap !== undefined && packet.cap !== this.latestCap) {
      this.latestCap = packet.cap
      this.capChanges++
    }
    this.first ??= packet.k
    this.latest = packet.k
    this.due = packet.due
    this.bytes += packet.payload.byteLength - 4 * this.options.tiles
    this.arrivals.push(now - packet.due)
    if (packet.key) {
      this.groups++
      if (packet.fallback) this.fallback++
    }
  }
  draw(row, now) {
    this.firstDraw ??= now
    this.lastDraw = now
    const age = now - row.due
    const clock = row.transportStats
    if (!clock.clockReliable) this.untimed++
    else if (age + clock.uncertaintyMs <= 350) this.confirmed++
    this.draws.push(age)
  }
  snapshot(now, receiver) {
    const packets = this.arrivals.length,
      draws = this.draws.length
    const ticks = packets ? this.latest - this.first + 1 : 0
    const span = draws ? Math.max(this.lastDraw - this.firstDraw, now - this.firstDraw - 50) : 0
    const expected = ticks
      ? Math.max(draws, ticks + Math.floor((now - this.due - this.options.delay) / 50))
      : 0
    return {
      ...this.options,
      latestCap: this.latestCap,
      capChanges: this.capChanges,
      elapsedMs: Math.round(now - this.start),
      packets,
      draws,
      firstDrawMs: draws ? Math.round(this.firstDraw - this.start) : null,
      mediaMbps: ticks ? (this.bytes * 8 * 20) / 1e6 / ticks : null,
      fps: span > 0 ? ((draws - 1) * 1000) / span : null,
      p95ArrivalMs: p95(this.arrivals),
      p95DrawMs: p95(this.draws),
      missing: ticks - packets,
      confirmed: this.confirmed,
      measuredTicks: this.options.transportOnly ? null : expected,
      untimed: this.untimed,
      groups: this.groups,
      fallback: this.fallback,
      receiver: receiver ? { ...receiver.stats } : null
    }
  }
}
