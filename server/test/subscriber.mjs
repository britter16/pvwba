// Load the same subscriber shipped to browsers into this Node process.
// esbuild resolves its imports from the server package without a second install.
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

export async function loadSubscriber() {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../../player/client.mjs', import.meta.url))],
    nodePaths: [fileURLToPath(new URL('../node_modules/', import.meta.url))],
    format: 'esm',
    target: 'es2022',
    platform: 'browser',
    bundle: true,
    write: false,
    pure: ['console.debug', 'console.info']
  })
  const code = Buffer.from(outputFiles[0].contents).toString('base64')
  const { connectPVWBA } = await import('data:text/javascript;base64,' + code)
  return connectPVWBA
}
