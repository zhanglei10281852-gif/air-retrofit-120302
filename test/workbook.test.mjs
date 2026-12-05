import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadScenario } from '../src/model.mjs'
import { Workbook } from '../src/workbook.mjs'

async function fresh(options = {}) {
  const scenario = await loadScenario()
  const workbook = new Workbook(scenario, options)
  return { scenario, workbook }
}

test('控制端只在实测 closed-confirmed 时才允许开始采样', async () => {
  const { workbook } = await fresh()
  const denied = workbook.control('T8', 'arm', { at: 100 })
  assert.equal(denied.ok, false)
  assert.equal(denied.reasons[0], '控制端不允许：field-review')
  assert.equal(workbook.control('T8', 'begin', { at: 100 }).ok, false)
})

test('补阀位与保压后可以完成一次完整试验并结算出区间', async () => {
  const { workbook } = await fresh()
  workbook.reportHoldPressure({ job: 'P7', bar: 6.35, at: 158 })
  workbook.reportValve({ branch: 'A', job: 'T8', state: 'closed-confirmed', at: 158 })
  assert.equal(workbook.control('T8', 'arm', { at: 158 }).state, 'armed')
  assert.equal(workbook.control('T8', 'begin', { at: 170 }).state, 'sampling')
  const sample = workbook.control('T8', 'sample', {
    at: 190, from: 170, to: 199,
    output: [97, 102], pBar: [6.15, 6.25], flow: [13, 14], stationKw: [23, 27], dewpointMarginC: 6
  })
  assert.equal(sample.ok, true)
  workbook.control('T8', 'finish', { at: 200 })
  workbook.reportValve({ branch: 'A', job: 'T8', state: 'open-confirmed', at: 200 })
  const settled = workbook.settle('T8')
  assert.equal(settled.assessment.kind, 'comparable')
  assert.equal(settled.assessment.basedOn, 'base7')
  assert.equal(settled.assessment.saving.flowNm3Min.mid, 2.5)
})

test('采样中阀位发生变化会中止并要求现场复核', async () => {
  const { workbook } = await fresh()
  workbook.reportHoldPressure({ job: 'P7', bar: 6.35, at: 158 })
  workbook.reportValve({ branch: 'A', job: 'T8', state: 'closed-confirmed', at: 158 })
  workbook.control('T8', 'arm', { at: 158 })
  workbook.control('T8', 'begin', { at: 170 })
  workbook.reportValve({ branch: 'A', job: 'T8', state: 'half-open', at: 185 })
  const result = workbook.control('T8', 'sample', {
    at: 185, from: 170, to: 199,
    output: [97, 102], pBar: [6.15, 6.25], flow: [13, 14], stationKw: [23, 27], dewpointMarginC: 6
  })
  assert.equal(result.ok, false)
  assert.match(result.reasons[0], /half-open/u)
  const state = workbook.control('T8', 'status', { at: 185 })
  assert.equal(state.state, 'review')
})

test('安全动作只接受模拟站来源', async () => {
  const { workbook } = await fresh()
  const rejected = workbook.reportValve({ branch: 'A', job: 'T8', state: 'closed-confirmed', at: 158, source: 'device' })
  assert.equal(rejected.accepted, false)
  assert.ok(rejected.reasons[0].includes('只接受模拟站'))
})

test('额度处置：保留可证明份额并把不确定份额转替代工况', async () => {
  const { workbook } = await fresh()
  const retired = workbook.disposeClaim({ voucher: 'S7', mode: 'replacement', from: 196, to: 233 })
  assert.equal(retired.ok, true)
  assert.equal(retired.disposition.proven, 0)
  assert.equal(retired.disposition.moved, 4)
  assert.equal(retired.disposition.to.window, 'T+196s–T+233s')
})

test('额度处置：修订未使用份额后给出补测预约视角', async () => {
  const { workbook } = await fresh()
  const revised = workbook.disposeClaim({ voucher: 'S7', mode: 'revise', from: 196, to: 233 })
  assert.equal(revised.ok, true)
  assert.equal(revised.disposition.unused, 4)
  assert.equal(revised.disposition.appointment.ok, false)
  assert.ok(revised.disposition.appointment.reasons.length > 0)
})

test('预约预订不会落到试验占用或保压承诺上', async () => {
  const { workbook } = await fresh()
  const denied = workbook.bookAppointment(196, 233)
  assert.equal(denied.booked, false)
  const freePlan = workbook.planAppointment(20, 28)
  if (freePlan.ok) {
    const booked = workbook.bookAppointment(20, 28)
    assert.equal(booked.booked, true)
    assert.equal(workbook.appointments.length, 1)
  }
})

test('试验采样写入模拟副本，不修改原始资料', async () => {
  const { workbook, scenario } = await fresh()
  workbook.recordMeasure({
    id: 'sim1', branch: 'A', from: 170, to: 200,
    mode: 'production-X', output: [97, 102], pBar: [6.2, 6.3],
    flow: [13, 14], stationKw: [23, 27], dewpointMarginC: 6
  })
  assert.equal(scenario.measures.length, 5)
  assert.ok(workbook.extraMeasures.length >= 1)
})
