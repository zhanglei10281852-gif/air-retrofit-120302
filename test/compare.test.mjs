import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadScenario } from '../src/model.mjs'
import { assessPair, recheck } from '../src/compare.mjs'

function scenario() { return loadScenario() }

test('修前修后条件等价时才给单点降耗', async () => {
  const s = await scenario()
  const base = s.measures.find(item => item.id === 'base7')
  const post = s.measures.find(item => item.id === 'post7')
  const result = assessPair(base, post, { contract: s.contract })
  assert.equal(result.kind, 'comparable')
  assert.equal(result.saving.flowNm3Min.mid, 4.5)
  assert.equal(result.saving.kw.mid, 6)
  assert.deepEqual(result.saving.flowNm3Min.low >= 0, true)
  assert.equal(result.coverage.ratio, 1)
})

test('换班次或换配方后不再算同一工况', async () => {
  const s = await scenario()
  const base = s.measures.find(item => item.id === 'base7')
  for (const id of ['post7r', 'c7']) {
    const candidate = s.measures.find(item => item.id === id)
    if (id === 'c7') continue
    const result = assessPair(base, candidate, { contract: s.contract })
    assert.equal(result.kind, 'not-comparable')
    assert.ok(result.reasons.some(reason => /production-Y|班产/u.test(reason)))
  }
})

test('过短的观测只给证据范围，不给正式对照', async () => {
  const s = await scenario()
  const base = s.measures.find(item => item.id === 'base7')
  const short = s.measures.find(item => item.id === 'short8')
  const result = assessPair(base, short, { contract: s.contract })
  assert.equal(result.kind, 'not-comparable')
  assert.ok(result.reasons.some(reason => /14s|25s/u.test(reason)))
})

test('公用干管上的支路之间不能直接对照', async () => {
  const s = await scenario()
  const base = s.measures.find(item => item.id === 'base7')
  const c = s.measures.find(item => item.id === 'c7')
  const result = assessPair(base, c, { contract: s.contract })
  assert.equal(result.kind, 'not-comparable')
  assert.ok(result.reasons.some(reason => /取压支路不同/u.test(reason)))
})

test('替换件工况不等价时额度部分保留、其余转替代工况', async () => {
  const s = await scenario()
  const base = s.measures.find(item => item.id === 'post7')
  const replacement = s.measures.find(item => item.id === 'post7r')
  const assessment = assessPair(base, replacement, { contract: s.contract })
  const claim = {
    voucher: 'S7', basedOn: 'post7', amount: 4, state: 'partly-used', at: 125
  }
  const result = recheck(claim, {
    assessment,
    base,
    replacement,
    slots: s.contract.replacementSlots,
    contract: s.contract
  })
  assert.equal(result.status, 'disputed')
  assert.equal(result.proven, 0)
  assert.equal(result.disputed, 4)
  assert.equal(result.retained.id, 'post7')
  assert.equal(result.alternatives.length, 2)
  assert.match(result.retained.note, /不能当新增减排/u)
})
