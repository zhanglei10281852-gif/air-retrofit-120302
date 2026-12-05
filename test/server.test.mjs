import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createApp } from '../src/server.mjs'

let app
let baseUrl

before(async () => {
  app = await createApp()
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${app.server.address().port}`
})

after(async () => {
  await new Promise(resolve => app.server.close(resolve))
})

async function call(method, path, body) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: response.status, body: await response.json() }
}

test('现场接口返回支路与共享干管约束', async () => {
  const { status, body } = await call('GET', '/api/site')
  assert.equal(status, 200)
  assert.deepEqual(Object.keys(body.site.branches).sort(), ['A', 'B', 'C'])
  assert.equal(body.site.trunk.maxFlowNm3Min, 35)
  assert.equal(body.simulatedOnly, true)
})

test('审计接口给出对照、试验与额度三类结果', async () => {
  const { status, body } = await call('GET', '/api/audit')
  assert.equal(status, 200)
  const byId = new Map(body.comparisons.map(item => [item.id, item]))
  assert.equal(byId.get('post7r').kind, 'not-comparable')
  assert.equal(byId.get('short8').kind, 'not-comparable')
  const claim = body.claims.find(item => item.voucher === 'S7')
  assert.equal(claim.status, 'disputed')
  assert.equal(claim.proven, 0)
  const t8 = body.trials.find(item => item.job === 'T8')
  assert.equal(t8.state, 'field-review')
})

test('未经确认的阀位不能解锁试验', async () => {
  const denied = await call('POST', '/api/trials/T8/control', { action: 'arm', at: 100 })
  assert.equal(denied.status, 409)
  assert.equal(denied.body.ok, false)
})

test('补现场回报后可以走完整条试验', async () => {
  const hold = await call('POST', '/api/hold-pressure', { job: 'P7', bar: 6.35, at: 158 })
  assert.equal(hold.status, 200)
  const close = await call('POST', '/api/trials/T8/report', { state: 'closed-confirmed', at: 158 })
  assert.equal(close.status, 200)

  const armed = await call('POST', '/api/trials/T8/control', { action: 'arm', at: 158 })
  assert.equal(armed.status, 200)
  const begun = await call('POST', '/api/trials/T8/control', { action: 'begin', at: 170 })
  assert.equal(begun.status, 200)
  const sampled = await call('POST', '/api/trials/T8/control', {
    action: 'sample', at: 190, from: 170, to: 199,
    output: [97, 102], pBar: [6.15, 6.25], flow: [13, 14], stationKw: [23, 27], dewpointMarginC: 6
  })
  assert.equal(sampled.status, 200)
  await call('POST', '/api/trials/T8/control', { action: 'finish', at: 200 })
  await call('POST', '/api/trials/T8/report', { state: 'open-confirmed', at: 200 })

  const settled = await call('GET', '/api/trials/T8/settle')
  assert.equal(settled.status, 200)
  assert.equal(settled.body.assessment.kind, 'comparable')
})

test('采样期间 half-open 会中止试验并留下复核', async () => {
  await call('POST', '/api/reset')
  await call('POST', '/api/hold-pressure', { job: 'P7', bar: 6.35, at: 158 })
  await call('POST', '/api/trials/T8/report', { state: 'closed-confirmed', at: 158 })
  await call('POST', '/api/trials/T8/control', { action: 'arm', at: 158 })
  await call('POST', '/api/trials/T8/control', { action: 'begin', at: 170 })
  await call('POST', '/api/trials/T8/report', { state: 'half-open', at: 185 })
  const rejected = await call('POST', '/api/trials/T8/control', {
    action: 'sample', at: 185, from: 170, to: 199,
    output: [97, 102], pBar: [6.15, 6.25], flow: [13, 14], stationKw: [23, 27], dewpointMarginC: 6
  })
  assert.equal(rejected.status, 409)
  assert.equal(rejected.body.ok, false)
  assert.match(rejected.body.reasons[0], /half-open/u)
  const status = await call('POST', '/api/trials/T8/control', { action: 'status', at: 185 })
  assert.equal(status.body.state, 'review')
})

test('维修预约被未解锁试验拦下，改约后成功', async () => {
  await call('POST', '/api/reset')
  const blocked = await call('POST', '/api/appointments', { from: 196, to: 233 })
  assert.equal(blocked.status, 409)
  assert.ok(blocked.body.reasons.some(reason => /未解锁/u.test(reason)))

  const free = await call('GET', '/api/appointments/free?from=20&to=28')
  assert.equal(free.status, 200)
  if (free.body.ok && free.body.freeSlots[0]) {
    const booked = await call('POST', '/api/appointments', { from: 20, to: 28 })
    assert.equal(booked.status, 201)
    assert.equal(booked.body.appointment.window, 'T+020s–T+028s')
  }
})

test('额度处置支持替代工况与修订补测两种方式', async () => {
  await call('POST', '/api/reset')
  const replacement = await call('POST', '/api/claims/dispose', { voucher: 'S7', mode: 'replacement' })
  assert.equal(replacement.status, 200)
  assert.equal(replacement.body.disposition.moved, 4)
  const revise = await call('POST', '/api/claims/dispose', { voucher: 'S7', mode: 'revise', from: 196, to: 233 })
  assert.equal(revise.status, 200)
  assert.ok(revise.body.disposition.appointment)
})

test('新部位与新班次可受理，但旧减排不结转', async () => {
  const noBaseline = await call('POST', '/api/parts', { partId: 'N4', branch: 'C', mode: 'production-X', measureId: 'c7', from: 145 })
  assert.equal(noBaseline.status, 409)
  assert.equal(noBaseline.body.status, 'needs-baseline')

  const newShift = await call('POST', '/api/parts', { partId: 'N3', branch: 'A', mode: 'production-Y', measureId: 'post7r', from: 74 })
  assert.equal(newShift.status, 409)
  assert.equal(newShift.body.status, 'needs-baseline')

  const newPart = await call('POST', '/api/parts', { partId: 'N2', branch: 'A', mode: 'production-X', measureId: 'short8', from: 127 })
  assert.equal(newPart.status, 201)
  assert.equal(newPart.body.claimable, true)
  assert.match(newPart.body.note, /不结转/u)
})

test('未知路径返回 404，坏 JSON 返回 500 且不崩溃', async () => {
  const missing = await call('GET', '/api/nope')
  assert.equal(missing.status, 404)
  const response = await fetch(baseUrl + '/api/hold-pressure', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad'
  })
  assert.equal(response.status, 500)
  const alive = await call('GET', '/api/site')
  assert.equal(alive.status, 200)
})
