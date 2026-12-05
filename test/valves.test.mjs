import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadScenario } from '../src/model.mjs'
import { assessSchedule, appointmentFits, freeSlots } from '../src/valves.mjs'

async function base() {
  const scenario = await loadScenario()
  return {
    scenario,
    site: scenario.site,
    valveEvents: scenario.valveEvents,
    measures: scenario.measures,
    holdReadings: []
  }
}

test('只回报 moving / fault 时留现场复核，不把 moving 当关闭', async () => {
  const s = await base()
  const trials = assessSchedule(s.site, s)
  const t8 = trials.find(item => item.jobId === 'T8')
  assert.equal(t8.state, 'field-review')
  assert.equal(t8.allowed, null)
  assert.ok(t8.evidence.some(item => /moving/u.test(item)))
  assert.ok(t8.evidence.some(item => /fault/u.test(item)))
})

test('half-open 时低压不能当修复效果，且留下现场复核', async () => {
  const scenario = await loadScenario()
  const site = scenario.site
  const trials = assessSchedule(site, {
    site,
    valveEvents: [
      { at: 100, seq: 0, device: 'VA', branch: 'A', state: 'closed-confirmed', kind: 'valve' },
      { at: 120, seq: 1, device: 'VA', branch: 'A', state: 'half-open', kind: 'valve' }
    ],
    measures: [], holdReadings: []
  })
  const t8 = trials.find(item => item.jobId === 'T8')
  assert.equal(t8.state, 'field-review')
  assert.ok(t8.evidence.some(item => /half-open.*较低压力不能当修复效果/u.test(item)))
})

test('补 closed-confirmed 后仍需保压实测才能放行', async () => {
  const s = await base()
  s.valveEvents = [
    { at: 158, seq: 0, device: 'VA', branch: 'A', state: 'closed-confirmed', kind: 'valve' }
  ]
  const pending = assessSchedule(s.site, s).find(item => item.jobId === 'T8')
  assert.equal(pending.state, 'needs-hold-check')

  s.holdReadings = [{ job: 'P7', bar: 6.35, at: 158 }]
  const ready = assessSchedule(s.site, s).find(item => item.jobId === 'T8')
  assert.equal(ready.state, 'ready')
  assert.ok(ready.allowed.from <= ready.allowed.to)
  assert.equal(ready.holds[0].verification, 'measured')
})

test('保压实测低于承诺时不给可做段', async () => {
  const s = await base()
  s.valveEvents = [
    { at: 158, seq: 0, device: 'VA', branch: 'A', state: 'closed-confirmed', kind: 'valve' }
  ]
  s.holdReadings = [{ job: 'P7', bar: 5.9, at: 158 }]
  const t8 = assessSchedule(s.site, s).find(item => item.jobId === 'T8')
  assert.equal(t8.state, 'blocked')
  assert.ok(t8.blockers.some(item => /低于承诺/u.test(item)))
})

test('露点余量不足时控制端不再允许该段', async () => {
  const s = await base()
  s.valveEvents = [
    { at: 158, seq: 0, device: 'VA', branch: 'A', state: 'closed-confirmed', kind: 'valve' }
  ]
  s.holdReadings = [{ job: 'P7', bar: 6.35, at: 158 }]
  s.measures = [
    ...s.measures,
    { id: 'wet', branch: 'A', from: 170, to: 200, dewpointMarginC: 3, output: { mid: 98 }, pBar: { mid: 6.2 }, flow: { mid: 13 }, stationKw: { mid: 25 } }
  ]
  const t8 = assessSchedule(s.site, s).find(item => item.jobId === 'T8')
  assert.equal(t8.state, 'blocked')
  assert.ok(t8.blockers.some(item => /露点余量/u.test(item)))
})

test('下一场维修不能借用试验未解锁的窗口', async () => {
  const s = await base()
  const trials = assessSchedule(s.site, s)
  const check = appointmentFits({ from: 196, to: 233 }, trials, s.site)
  assert.equal(check.ok, false)
  assert.ok(check.reasons.some(item => /未解锁/u.test(item)))
  const free = freeSlots({ from: 150, to: 300 }, trials, s.site)
  assert.ok(free.every(slot => slot.to > slot.from))
})

test('同一支路两场试验按先后串行，不互相借用隔离段', async () => {
  const s = await base()
  s.valveEvents = [
    { at: 110, seq: 0, device: 'VA', branch: 'A', state: 'closed-confirmed', kind: 'valve' },
    { at: 170, seq: 1, device: 'VA', branch: 'A', state: 'open-confirmed', kind: 'valve' },
    { at: 200, seq: 2, device: 'VA', branch: 'A', state: 'closed-confirmed', kind: 'valve' },
    { at: 250, seq: 3, device: 'VA', branch: 'A', state: 'open-confirmed', kind: 'valve' }
  ]
  s.holdReadings = [{ job: 'P7', bar: 6.35, at: 130 }, { job: 'P7', bar: 6.3, at: 210 }]
  const trials = assessSchedule(s.site, s)
  const t8 = trials.find(item => item.jobId === 'T8')
  const t9 = trials.find(item => item.jobId === 'T9')
  assert.ok(['ready', 'completed'].includes(t8.state))
  assert.ok(['ready', 'completed'].includes(t9.state))
  assert.ok(t8.allowed.to <= t9.allowed.from)
})
