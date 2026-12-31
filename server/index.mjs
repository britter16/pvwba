import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import * as QMux from '@moq/qmux'
import { WebSocketServer } from 'ws'
import { loadMedia, profile } from './media.mjs'
import { publish, version } from './publisher.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const player = resolve(here, '../player')

async function buildPlayer() {
  const result = await build({
    entryPoints: [resolve(player, 'app.mjs')],
    nodePaths: [resolve(here, 'node_modules')],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    minify: true,
    write: false,
    legalComments: 'inline',
    pure: ['console.debug', 'console.info']
  })
  return result.outputFiles[0].contents
}

function staticHandler(media) {
  // Map request paths to specific public files. Do not serve the media folder,
  // raw banks, dependency tree or project directory as a static root.
  const files = new Map([
    ['/', ['text/html', resolve(player, 'index.html')]],
    ['/index.html', ['text/html', resolve(player, 'index.html')]],
    ['/style.css', ['text/css', resolve(player, 'style.css')]],
    ['/map.jpg', ['image/jpeg', resolve(player, 'map.jpg')]],
    ['/mark.svg', ['image/svg+xml', resolve(here, '../web/mark.svg')]],
    ['/400Regular.woff', ['font/woff', resolve(here, '../web/400Regular.woff')]],
    ['/700Bold.woff', ['font/woff', resolve(here, '../web/700Bold.woff')]],
    ['/Manrope-OFL.txt', ['text/plain', resolve(here, '../web/Manrope-OFL.txt')]]
  ])
  let bundle
  return async (request, response) => {
    response.setHeader('Cache-Control', 'no-cache')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Frame-Options', 'DENY')
    if (!['HEAD', 'GET'].includes(request.method)) {
      return response.writeHead(405, { Allow: 'GET, HEAD' }).end()
    }
    const path = request.url.split('?')[0]
    if (path === '/moq-live') return response.writeHead(426, { Upgrade: 'websocket' }).end()
    let type, data
    try {
      if (path === '/media/guide.bin') {
        type = 'application/octet-stream'
        data = media.guide
      } else if (path === '/media/manifest.json') {
        type = 'application/json'
        data = Buffer.from(JSON.stringify(media.manifest))
      } else if (path === '/app.js') {
        type = 'text/javascript'
        bundle ??= buildPlayer()
        data = await bundle
      } else {
        if (!files.has(path)) return response.writeHead(404).end()
        const [mime, file] = files.get(path)
        type = mime
        data = readFileSync(file)
      }
      response.writeHead(200, { 'Content-Type': type, 'Content-Length': data.byteLength })
      response.end(request.method === 'HEAD' ? undefined : data)
    } catch {
      bundle = undefined
      response.writeHead(500).end('Could not load the player.')
    }
  }
}

function protocol(offered) {
  return QMux.selectSubprotocol(offered, {
    protocols: [version],
    versions: { [version]: null },
    requireProtocol: true
  })
}

function upgrade(server, sockets, media, handleSession) {
  server.on('upgrade', (request, connection, head) => {
    function reject(status) {
      connection.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
    let url, options
    try {
      if (request.method !== 'GET' || request.url.split('?')[0] !== '/moq-live') {
        return reject('404 Not Found')
      }
      url = new URL(request.url, 'http://' + request.headers.host)
      const origin = request.headers.origin
      const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(connection.remoteAddress)
      if (origin ? origin !== url.origin : !loopback) return reject('403 Forbidden')
      if (!protocol(request.headers['sec-websocket-protocol'])) return reject('400 Bad Request')
      options = profile(url, media)
    } catch {
      return reject('400 Bad Request')
    }
    sockets.handleUpgrade(request, connection, head, (socket) => {
      socket.on('error', () => socket.terminate())
      socket.binaryType = 'arraybuffer'
      const transport = QMux.Session.accept(socket, {
        protocol: socket.protocol,
        config: { maxStreams: 32, receiveWindow: 262144, streamReceiveWindow: 65536 }
      })
      handleSession({ transport, url, options, media, socket }).catch(() => {
        transport.close()
        if (socket.readyState === 1) socket.close(1011, 'Media unavailable')
      })
    })
  })
}

export async function startServer({
  host = '127.0.0.1',
  port = 4173,
  mediaDir = resolve(here, '../media/ski'),
  metadataOnly = false,
  handleSession = publish
} = {}) {
  if (metadataOnly && handleSession === publish)
    throw new Error('The publisher requires local banks')
  const media = loadMedia(mediaDir, { metadataOnly })
  const server = createServer(staticHandler(media))
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 16384,
    handleProtocols: (offered) => protocol([...offered])
  })
  upgrade(server, sockets, media, handleSession)
  server.listen(port, host)
  await once(server, 'listening')
  const name = host.includes(':') ? '[' + host + ']' : host
  const url = new URL('http://' + name + ':' + server.address().port)
  async function close() {
    if (!server.listening) return
    const done = once(server, 'close')
    server.close()
    const drained = once(sockets, 'close')
    sockets.close()
    for (const socket of sockets.clients) socket.close(1000, 'Server stopping')
    const timeout = setTimeout(() => {
      for (const socket of sockets.clients) socket.terminate()
    }, 1000)
    server.closeAllConnections()
    try {
      await Promise.all([done, drained])
    } finally {
      clearTimeout(timeout)
    }
  }
  return { url, close, media, server }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '4173' },
      media: { type: 'string' }
    }
  })
  const service = await startServer({
    host: values.host,
    port: Number(values.port),
    mediaDir: values.media
  })
  console.log(
    'PVWBA player at ' + service.url.href + ' (' + service.media.manifest.tiles + ' tiles)'
  )
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close())
}
