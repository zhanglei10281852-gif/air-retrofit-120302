// 对照计算。修前/修后不在同一窗口，不能要求时间重叠；
// 要求的是同一支路取压点、同一工作模式、班产落在容差、压力对得上，
// 并且两侧观测各自达到最低对照时长。低于时长的只给下限与证据范围。

import { fmtWindow } from './time.mjs'

export function observationS(measure) {
  return Math.max(0, measure.to - measure.from)
}

export function sameCondition(base, candidate, contract) {
  const reasons = []
  const [low, high] = contract.productionTolerance
  if (base.branch !== candidate.branch) {
    reasons.push(`取压支路不同（${base.branch} / ${candidate.branch}），公共干管有损失，不能直接对照`)
  }
  if (candidate.mode !== contract.refMode) {
    reasons.push(`模式 ${candidate.mode} 不是核定模式 ${contract.refMode}`)
  }
  if (base.mode !== contract.refMode) {
    reasons.push(`基准模式 ${base.mode} 不是核定模式 ${contract.refMode}`)
  }
  if (base.mode !== candidate.mode) {
    reasons.push(`两侧模式不同（${base.mode} / ${candidate.mode}）`)
  }
  for (const [label, item] of [['基准', base], ['复测', candidate]]) {
    if (item.output.mid < low || item.output.mid > high) {
      reasons.push(`${label}班产 ${item.output.mid} 不在 ${low}–${high}`)
    }
  }
  const tapDelta = Math.abs(base.pBar.mid - candidate.pBar.mid)
  if (tapDelta > contract.pressureMatchBar) {
    reasons.push(`取压点相差 ${tapDelta.toFixed(2)} bar，超过 ${contract.pressureMatchBar} bar`)
  }
  for (const [label, item] of [['基准', base], ['复测', candidate]]) {
    if (observationS(item) < contract.minimumComparableS) {
      reasons.push(`${label} ${item.id} 仅 ${observationS(item)}s，不足 ${contract.minimumComparableS}s`)
    }
  }
  return { ok: reasons.length === 0, reasons: reasons.length ? reasons : ['工况等价'] }
}

// 修前减修后：流量与站输入都按 base - post，方向随差值。
export function deltaOf(baseRange, postRange) {
  return {
    low: baseRange.lo - postRange.hi,
    mid: baseRange.mid - postRange.mid,
    high: baseRange.hi - postRange.lo,
    direction: baseRange.mid >= postRange.mid ? 'drop' : 'rise'
  }
}

function roundDelta(value) {
  return Math.round(value * 100) / 100
}

export function assessPair(base, candidate, ctx) {
  const { contract, replacementOf } = ctx
  const condition = sameCondition(base, candidate, contract)
  const replaces = replacementOf?.get(candidate.id)?.id ?? null

  if (!condition.ok) {
    return {
      id: candidate.id,
      basedOn: base.id,
      kind: 'not-comparable',
      conditionOk: false,
      reasons: condition.reasons,
      replaces,
      evidence: {
        base: { id: base.id, branch: base.branch, mode: base.mode, output: base.output.mid, window: fmtWindow(base.from, base.to) },
        post: { id: candidate.id, branch: candidate.branch, mode: candidate.mode, output: candidate.output.mid, window: fmtWindow(candidate.from, candidate.to) },
        retainedS: { base: observationS(base), post: observationS(candidate) }
      }
    }
  }

  const requiredS = contract.minimumComparableS
  const coveredS = Math.min(observationS(base), observationS(candidate))
  const ratio = Math.min(1, coveredS / requiredS)
  const kw = deltaOf(base.stationKw, candidate.stationKw)
  const flow = deltaOf(base.flow, candidate.flow)
  const provisional = ratio < 1

  return {
    id: candidate.id,
    basedOn: base.id,
    kind: provisional ? 'provisional' : 'comparable',
    conditionOk: true,
    reasons: condition.reasons,
    replaces,
    branch: candidate.branch,
    mode: candidate.mode,
    output: candidate.output.mid,
    pressureTap: { base: base.pBar.mid, post: candidate.pBar.mid },
    coverage: { coveredS, requiredS, ratio },
    stationInputKw: {
      base: base.stationKw.mid,
      post: candidate.stationKw.mid,
      delta: roundDelta(kw.mid),
      provisional: provisional ? { low: Math.max(0, roundDelta(kw.low * ratio)), high: roundDelta(kw.high) } : null
    },
    branchFlowNm3Min: {
      base: base.flow.mid,
      post: candidate.flow.mid,
      delta: roundDelta(flow.mid),
      direction: flow.direction
    },
    saving: {
      flowNm3Min: provisional
        ? { low: Math.max(0, roundDelta(flow.low * ratio)), mid: Math.max(0, roundDelta(flow.mid * ratio)) }
        : { low: roundDelta(flow.low), mid: roundDelta(flow.mid) },
      kw: provisional
        ? { low: Math.max(0, roundDelta(kw.low * ratio)), mid: Math.max(0, roundDelta(kw.mid * ratio)) }
        : { low: roundDelta(kw.low), mid: roundDelta(kw.mid) }
    },
    evidenceRange: {
      baseWindow: fmtWindow(base.from, base.to),
      postWindow: fmtWindow(candidate.from, candidate.to),
      provisional,
      note: provisional
        ? `仅覆盖 ${coveredS}/${requiredS}s，只给下限，未覆盖份额另行补测`
        : '两侧观测均满足最低对照时长'
    }
  }
}

// 已结算额度的复核：基础来件被替换后工况不等价时，保留可证明部分、其余转替代工况或补测。
// 复用量按「基准票面份额」从可证明的对照里取；旧产量变化只作该工况的历史证据。
export function recheck(claim, ctx) {
  const { assessment, base, replacement, slots = [], contract } = ctx
  const total = claim.amount
  const comparableSaving = assessment && assessment.conditionOk
    ? assessment.saving.flowNm3Min.mid ?? 0
    : 0
  const proven = Math.max(0, Math.min(total, Math.round(comparableSaving * 100) / 100))
  const disputed = Math.round((total - proven) * 100) / 100
  const accepted = proven === total && total > 0
  const alternatives = slots.map(slot => {
    const [from, to] = Array.isArray(slot) ? slot : [slot.from, slot.to]
    return {
      from, to, window: fmtWindow(from, to),
      minS: contract.minimumComparableS,
      note: `替代工况 ${fmtWindow(from, to)} 需实测站电表与班产`
    }
  })
  return {
    voucher: claim.voucher,
    basedOn: claim.basedOn,
    amount: total,
    state: claim.state,
    status: accepted ? 'accepted' : proven > 0 ? 'partly-proven' : 'disputed',
    proven,
    disputed,
    unused: disputed,
    reasons: assessment?.reasons ?? ['基准被替换且工况不等价'],
    retained: base ? {
      id: base.id,
      branch: base.branch,
      mode: base.mode,
      output: base.output.mid,
      window: fmtWindow(base.from, base.to),
      note: '旧产量变化只能作为该工况的历史证据，不能当新增减排'
    } : null,
    replacement: replacement ? {
      id: replacement.id,
      mode: replacement.mode,
      output: replacement.output.mid,
      window: fmtWindow(replacement.from, replacement.to),
      usableS: observationS(replacement)
    } : null,
    alternatives,
    action: accepted
      ? '维持额度'
      : alternatives.length
        ? '保留可证明部分；把不确定份额放到有计量的替代工况，另约现场补成正式比对'
        : '保留可证明部分；修订未使用份额后改约一段现场补测'
  }
}

// 新部位 / 新班次：只承认本支路本模式自己的修前基准，不回填旧额度。
// 新班次不在核定模式内时受理为证据，但要标注需修订合同才可申领。
export function admitPart(part, ctx) {
  const { measures, contract } = ctx
  const base = measures
    .filter(item => item.branch === part.branch
      && item.mode === part.mode
      && item.id !== part.measureId
      && item.from < (part.from ?? Infinity))
    .sort((a, b) => b.to - a.to || a.seq - b.seq)[0]
  if (!base) {
    return {
      partId: part.partId,
      accepted: false,
      status: 'needs-baseline',
      claimable: false,
      reasons: [`支路 ${part.branch} 在 ${part.measureId} 之前没有与 ${part.mode} 同工况的基准`],
      requiredS: contract.minimumComparableS,
      nextAction: `先在 ${part.branch} 的 ${part.mode} 班次上补一段修前观测，再与本部位比较`
    }
  }
  const refMode = base.mode === contract.refMode
  const usableS = observationS(base)
  const longEnough = usableS >= contract.minimumComparableS
  return {
    partId: part.partId,
    accepted: true,
    status: !refMode ? 'accepted-evidence-only' : longEnough ? 'accepted-claimable' : 'accepted-evidence-only',
    claimable: refMode && longEnough,
    baseline: {
      id: base.id, branch: base.branch, mode: base.mode,
      output: base.output.mid, window: fmtWindow(base.from, base.to), usableS
    },
    measureId: part.measureId,
    note: !refMode
      ? `班次 ${part.mode} 不在核定模式 ${contract.refMode} 内，先作为可证据范围受理，申领需修订合同覆盖该班次`
      : longEnough
        ? '新部位建立自己的对照；既有额度的已用份额不结转'
        : `基准 ${base.id} 仅 ${usableS}s，不足 ${contract.minimumComparableS}s，只能作证据，申领需补足基准`,
    nextAction: !refMode
      ? '把该班次纳入合同或改回核定模式复测，旧额度的产量差不结转'
      : longEnough
        ? '与新部位的修后观测配对后结算'
        : `为 ${part.branch} 的 ${part.mode} 补一段不少于 ${contract.minimumComparableS}s 的修前基准`
  }
}
