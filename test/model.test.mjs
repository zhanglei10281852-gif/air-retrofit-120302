import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadScenario, effectiveMeasures, pickBaseline } from '../src/model.mjs'

test('来件按原始顺序解析，替换关系保留原件', async () => {
  const scenario = await loadScenario()
  assert.deepEqual(scenario.measures.map(item => item.id), ['base7', 'post7', 'post7r', 'short8', 'c7'])
  const effective = effectiveMeasures(scenario.measures)
  assert.equal(effective.byId.get('post7').id, 'post7')
  assert.equal(effective.replacementOf.get('post7').id, 'post7r')
  assert.equal(effective.duplicates.length, 0)
})

test('支路、模式、取压点都能从设备标识推出', async () => {
  const scenario = await loadScenario()
  const a = scenario.measures.filter(item => item.branch === 'A')
  assert.equal(a.length, 4)
  assert.equal(scenario.measures.find(item => item.id === 'c7').branch, 'C')
})

test('基准必须是同支路、核定模式且自身达到最低对照时长', async () => {
  const scenario = await loadScenario()
  const short = scenario.measures.find(item => item.id === 'short8')
  const effective = effectiveMeasures(scenario.measures)
  const base = pickBaseline([...effective.byId.values()], {
    id: 'T8-sample', branch: 'A', mode: 'production-X', from: 170
  }, scenario.contract, effective.replacementOf)
  assert.equal(base.id, 'base7')
  assert.ok(base.to - base.from >= scenario.contract.minimumComparableS)
  assert.notEqual(short.id, base.id)
})

test('低于最低时长的来件在 issues 中明说', async () => {
  const scenario = await loadScenario()
  assert.ok(scenario.issues.some(issue => /short8.*14s/u.test(issue)))
})
