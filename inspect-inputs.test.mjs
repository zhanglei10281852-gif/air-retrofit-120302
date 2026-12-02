import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadInputs } from './inspect-inputs.mjs'

test('读取设备来件，保持收件顺序和原始载荷', async () => {
  const { site, events } = await loadInputs()
  assert.deepEqual(Object.keys(site), ["branches", "trunk", "jobs", "contract"])
  assert.deepEqual(events.map(event => event.receivedAt), [62, 78, 96, 103, 110, 117, 129, 136, 145, 158, 176])
  assert.deepEqual(events.filter(event => event.type === "measure").map(event => event.payload), [{"id": "base7", "from": 31, "to": 61, "mode": "production-X", "output": [96, 100], "pBar": [6.2, 6.3], "flow": [15, 17], "stationKw": [28, 32], "dewpointMarginC": 7}, {"id": "post7", "from": 74, "to": 101, "mode": "production-X", "output": [98, 101], "pBar": [6.1, 6.3], "flow": [11, 12], "stationKw": [22, 26], "dewpointMarginC": 5}, {"id": "post7r", "replaces": "post7", "from": 74, "to": 101, "mode": "production-Y", "output": [78, 84], "pBar": [6.1, 6.3], "flow": [11, 12], "stationKw": [22, 26], "dewpointMarginC": 5}, {"id": "short8", "from": 127, "to": 141, "mode": "production-X", "output": [96, 102], "pBar": [6.2, 6.3], "flow": [13, 14], "stationKw": [24, 27], "dewpointMarginC": 6}, {"id": "c7", "from": 145, "to": 171, "mode": "production-X", "output": [97, 101], "pBar": [6.15, 6.25], "flow": [12, 13], "stationKw": [24, 28], "dewpointMarginC": 6}])
})

test('换工作目录仍可查看配套资料', async () => {
  const entry = fileURLToPath(new URL('./inspect-inputs.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [entry], { cwd: tmpdir(), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).frames, 11)
})

test('坏的设备来件报告具体文件和序号', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'device-input-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'site.json'), '{}')
  await writeFile(join(directory, 'telemetry.json'), '{"events":[{"type":"no-device"}]}')
  await assert.rejects(loadInputs(directory), /telemetry\.json.*第 1 条/u)
})
