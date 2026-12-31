import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as pvwba from 'pvwba'

const root = resolve(import.meta.dirname, '..')

test('the entry point exports the selector and projection API without a browser', () => {
  assert.deepEqual(Object.keys(pvwba).sort(), [
    'History',
    'allocator',
    'fov',
    'geometry',
    'makeSolver',
    'project',
    'readGuide'
  ])
})

test('the runnable example fits the group limit using actual encoded access units', () => {
  // Run from another directory so file access must be relative to the package.
  const output = execFileSync(process.execPath, [resolve(root, 'examples/select.mjs')], {
    cwd: import.meta.dirname,
    encoding: 'utf8'
  })
  const { group, plan, bytes, limitBytes } = JSON.parse(output)
  assert.equal(group, 0)
  assert.match(plan, /^[0-6]{32}$/)
  assert.equal(limitBytes, 105876)
  const bank = readFileSync(resolve(root, 'media/ski/banks/0.bin'))
  // A bank indexes ten pictures per tile, ordered by level and then tile.
  const encodedBytes = [...plan].reduce((total, level, tile) => {
    const first = (Number(level) * plan.length + tile) * 10
    return total + bank.readUInt32LE(4 * (first + 10)) - bank.readUInt32LE(4 * first)
  }, 0)
  assert.equal(bytes, encodedBytes)
  assert.ok(bytes > 0 && bytes <= limitBytes)
})

test('all 72 strict path scores respect their reference rates and reproduce the win counts', () => {
  const rows = readFileSync(resolve(root, 'benchmarks/paths.csv'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((r) => r.split(','))
  for (const cap of ['1.5', '2', '3']) {
    const subset = rows.filter((r) => r[0] === 'strict' && r[1] === cap)
    const overall = subset.find((r) => r[2] === 'all')
    const paths = subset.filter((r) => r !== overall)
    assert.equal(paths.length, 24)
    assert.equal(paths.filter((r) => +r[6] > 0).length, +overall[8])
    assert.ok(paths.every((r) => +r[5] <= +r[3] + 0.000001))
  }
})
