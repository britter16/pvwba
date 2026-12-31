// One-command loopback pair for development. The standalone commands can put
// the publisher and relay on different machines.
import { parseArgs } from 'node:util'
import { startServer } from './index.mjs'
import { checkSource, relayTo } from './relay.mjs'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.PORT || '4174' },
    media: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' }
  }
})
const port = Number(values.port)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid port')
const source = await startServer({ port: 0, mediaDir: values.media })
let relay
async function close() {
  await relay?.close()
  await source.close()
}
try {
  await checkSource(source.url, source.media.manifest)
  relay = await startServer({
    port,
    host: values.host,
    mediaDir: values.media,
    metadataOnly: true,
    handleSession: relayTo(source.url)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, close)
  console.log('Origin', source.url.href)
  console.log('Open the PVWBA relay player at', relay.url.href)
} catch (error) {
  await close()
  throw error
}
