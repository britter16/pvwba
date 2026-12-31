import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

const read = (name) => readFileSync(resolve(root, name), 'utf8')
test('local documentation, media and license links resolve in the repository', () => {
  const docs = [
    'README.md',
    'STYLE_GUIDE.md',
    'CONTRIBUTING.md',
    'THIRD_PARTY.md',
    'benchmarks/README.md',
    'server/README.md',
    'encoder/README.md',
    'player/README.md',
    ...readdirSync(resolve(root, 'docs'))
      .filter((file) => file.endsWith('.md'))
      .map((file) => 'docs/' + file)
  ]
  for (const file of docs) {
    for (const [, link] of read(file).matchAll(/(?:\]\(|(?:href|src)=")([^"\s)]+)/g)) {
      if (/^(https?:|mailto:|#)/i.test(link)) continue
      assert.ok(
        existsSync(resolve(root, dirname(file), link.split('#')[0])),
        file + ' references ' + link
      )
    }
  }
})

test('the README and benchmark tables match all four 32-tile results at display precision', () => {
  const [keys, ...rows] = read('benchmarks/grid-results.csv')
    .trim()
    .split(/\r?\n/)
    .map((row) => row.split(','))
  const summaries = rows
    .map((row) => Object.fromEntries(keys.map((key, i) => [key, Number(row[i])])))
    .filter(({ tiles }) => tiles === 32)
  assert.deepEqual(
    summaries.map(({ cap }) => cap),
    [1, 1.5, 2, 3]
  )
  const readme = read('README.md').replaceAll('**', '')
  const benchmark = read('benchmarks/README.md').replaceAll('−', '-')
  for (const result of summaries) {
    const rates = [
      result.cap + ' Mb/s',
      result.control_Mbps.toFixed(3) + ' Mb/s',
      result.actual_Mbps.toFixed(3) + ' Mb/s',
      result.gain_pct.toFixed(1) + '%'
    ]
    const wins = result.wins + '/24'
    const stress = result.stress_gain_pct.toFixed(2) + '%'
    assert.ok(readme.includes([...rates, wins].join(' | ')), result.cap + ' Mb/s summary')
    assert.ok(benchmark.includes([...rates, stress, wins].join(' | ')), result.cap + ' Mb/s stress')
  }
})
