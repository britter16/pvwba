import { Clock, Connection, Origin, Path } from '@moq/net'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadMedia } from './media.mjs'
import { pathToFileURL } from 'node:url'
import { startServer } from './index.mjs'

// The operator chooses the upstream once. A viewer controls its rate and
// reserve only. Never interpret a request path as an upstream address.
export function upstreamURL(input) {
  const root = new URL(input)
  if (
    !['http:', 'https:'].includes(root.protocol) ||
    root.username ||
    root.password ||
    root.search ||
    root.hash ||
    !['/', '/moq-live'].includes(root.pathname)
  ) {
    throw new Error('Expected an HTTP(S) origin or /moq-live endpoint')
  }
  return new URL('/moq-live', root)
}

// Claim both paths before accepting subscriptions. A subscriber may ask for
// its first clock sample before the other hop finishes its handshake.
function bind(origin, path) {
  const claim = origin.claim(Path.from(path))
  claim.announce()
  return async (peer) => {
    for await (const request of claim.requested()) {
      if (request.path !== path) request.reject(new Error('Unknown broadcast'))
      else request.serve(peer.consumeBroadcast(path))
    }
  }
}

// Two independent MoQ sessions per viewer. The origin's output depends on this
// viewer's selections, so no broadcast or selection state is shared across them.
export function relayTo(input, observe = () => {}) {
  const upstream = upstreamURL(input)
  return async function relay({ transport, url, options, socket }) {
    if (upstream.origin === url.origin) throw new Error('Relay must use a separate upstream')
    const endpoint = new URL(upstream)
    endpoint.searchParams.set('cap', String(options.cap))
    endpoint.searchParams.set('reserve', String(options.reserve))
    const media = new Origin.Producer()
    const selections = new Origin.Producer()
    const forwardMedia = bind(media, 'pvwba/v1')
    const forwardSelections = bind(selections, 'pvwba/selection')
    const aborter = new AbortController()
    const common = { versions: ['moq-lite-07'], timeout: Clock.Duration.secs(7) }
    let down,
      up,
      stopped = false
    const close = () => {
      if (stopped) return
      stopped = true
      aborter.abort()
      up?.abort()
      down?.abort()
      transport.close()
      media.close()
      selections.close()
    }
    socket.once('close', close)
    try {
      down = await Connection.accept({
        ...common,
        transport,
        url,
        publish: media.consume()
      })
      if (stopped) {
        down.abort()
        return
      }
      down.closed.then(close, close)
      up = await Connection.connect({
        ...common,
        url: endpoint,
        signal: aborter.signal,
        webtransport: { enabled: false },
        websocket: { enabled: true },
        publish: selections.consume()
      })
      if (stopped) {
        up.abort()
        return
      }
      observe({ downstream: down.version, upstream: up.version })
      await Promise.race([down.closed, up.closed, forwardMedia(up), forwardSelections(down)])
    } catch (error) {
      if (!stopped) throw error
    } finally {
      socket.off('close', close)
      close()
    }
  }
}

// Do not silently pair a viewer's guide with a different recording on the
// upstream. The manifest includes the guide and all media bank checksums.
export async function checkSource(input, manifest) {
  const endpoint = new URL('/media/manifest.json', upstreamURL(input))
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(5000), redirect: 'error' })
  if (!response.ok || !isDeepStrictEqual(await response.json(), manifest)) {
    throw new Error(
      'Origin package does not match the relay manifest. Check --media and --upstream.'
    )
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '4174' },
      upstream: { type: 'string', default: 'http://127.0.0.1:4173' },
      media: { type: 'string' }
    }
  })
  const mediaDir = values.media
    ? resolve(values.media)
    : fileURLToPath(new URL('../media/ski/', import.meta.url))
  const { manifest } = loadMedia(mediaDir, { metadataOnly: true })
  await checkSource(values.upstream, manifest)
  const service = await startServer({
    host: values.host,
    port: Number(values.port),
    mediaDir,
    metadataOnly: true,
    handleSession: relayTo(values.upstream)
  })
  console.log('PVWBA relay', service.url.href, '→', upstreamURL(values.upstream).href)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close())
}
