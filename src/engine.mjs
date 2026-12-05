// 汇总视图：把来件、对照、额度、试验窗口组合成一次可复核的审计结果。

import { effectiveMeasures, pickBaseline } from './model.mjs'
import { assessPair, recheck, admitPart } from './compare.mjs'
import { assessSchedule, appointmentFits, freeSlots } from './valves.mjs'
import { fmtWindow } from './time.mjs'

export class Audit {
  constructor(scenario, extra = {}) {
    this.scenario = scenario
    this.extraValve = extra.valveEvents ?? []
    this.extraMeasures = extra.measures ?? []
    this.holdReadings = extra.holdReadings ?? []
  }

  get site() { return this.scenario.site }
  get valveEvents() { return [...this.scenario.valveEvents, ...this.extraValve] }
  get measures() { return [...this.scenario.measures, ...this.extraMeasures] }
  get claims() { return [...this.scenario.claims] }
  get effective() { return effectiveMeasures(this.measures) }

  ctx() {
    return {
      contract: this.site.contract,
      settleS: this.site.trunk.settleS,
      replacementOf: this.effective.replacementOf
    }
  }

  baselineFor(measure) {
    return pickBaseline([...this.effective.byId.values()], measure, this.site.contract, this.effective.replacementOf)
  }

  comparisons() {
    const out = []
    for (const measure of this.effective.byId.values()) {
      if (this.effective.replacementOf.has(measure.id)) continue
      const base = this.baselineFor(measure)
      if (!base) {
        out.push({
          id: measure.id,
          kind: 'needs-baseline',
          reasons: [`支路 ${measure.branch} 没有更早的 ${this.site.contract.refMode} 基准`]
        })
        continue
      }
      out.push(assessPair(base, measure, this.ctx()))
    }
    return out
  }

  trials() {
    return assessSchedule(this.site, {
      site: this.site,
      valveEvents: this.valveEvents,
      measures: this.measures,
      holdReadings: this.holdReadings
    })
  }

  claimsView() {
    const comparisons = new Map(this.comparisons().map(item => [item.id, item]))
    return this.claims.map(claim => {
      const base = this.effective.byId.get(claim.basedOn) ?? this.measures.find(item => item.id === claim.basedOn)
      const replacement = this.effective.replacementOf.get(claim.basedOn) ?? null
      let assessment = comparisons.get(claim.basedOn)
      let effectiveId = claim.basedOn
      if (replacement) {
        assessment = base ? assessPair(base, replacement, this.ctx()) : null
        effectiveId = replacement.id
      }
      const owned = recheck(claim, {
        assessment,
        base,
        replacement,
        slots: this.site.contract.replacementSlots,
        contract: this.site.contract,
        settleS: this.site.trunk.settleS
      })
      return {
        ...owned,
        effectiveBasedOn: effectiveId,
        basisKind: assessment?.kind ?? 'missing',
        impact: this.impactOf(claim)
      }
    })
  }

  impactOf(claim) {
    const impacts = []
    const base = this.effective.byId.get(claim.basedOn)
    if (base) {
      impacts.push({
        kind: 'claim-basis',
        on: base.id,
        window: fmtWindow(base.from, base.to),
        note: `额度是在 ${base.mode} 的这班观测上核定的`
      })
    }
    const replacement = this.effective.replacementOf.get(claim.basedOn)
    if (replacement) {
      impacts.push({
        kind: 'recheck',
        on: replacement.id,
        window: fmtWindow(replacement.from, replacement.to),
        note: '复核用了这班观测，工况与核定班不等价'
      })
    }
    for (const trial of this.trials()) {
      if (trial.allowed) {
        impacts.push({
          kind: 'trial-window',
          on: trial.jobId,
          window: fmtWindow(trial.allowed.from, trial.allowed.to),
          note: '试验要用的隔离窗口，补测需避开'
        })
      }
    }
    return impacts
  }

  appointment(from, to) {
    const trials = this.trials()
    const check = appointmentFits({ from, to }, trials, this.site)
    return {
      request: { from, to, window: fmtWindow(from, to) },
      ...check,
      freeSlots: freeSlots({ from, to }, trials, this.site).map(slot => ({
        from: slot.from, to: slot.to, window: fmtWindow(slot.from, slot.to)
      }))
    }
  }

  admitPart(part) {
    return admitPart(part, {
      measures: [...this.effective.byId.values()],
      contract: this.site.contract,
      settleS: this.site.trunk.settleS
    })
  }

  summary() {
    const comparisons = this.comparisons()
    return {
      measures: [...this.effective.byId.values()].map(item => ({
        id: item.id,
        branch: item.branch,
        mode: item.mode,
        window: fmtWindow(item.from, item.to),
        durationS: item.durationS,
        replacedBy: this.effective.replacementOf.get(item.id)?.id ?? null
      })),
      duplicates: this.effective.duplicates,
      comparisons: comparisons.map(item => ({
        id: item.id,
        basedOn: item.basedOn,
        kind: item.kind,
        reasons: item.reasons,
        coverage: item.coverage ?? null,
        saving: item.saving ?? null,
        replaces: item.replaces ?? null,
        evidenceRange: item.evidenceRange ?? null
      })),
      trials: this.trials().map(trial => ({
        job: trial.jobId,
        branch: trial.branch,
        window: fmtWindow(trial.window.from, trial.window.to),
        state: trial.state,
        allowed: trial.allowed ? fmtWindow(trial.allowed.from, trial.allowed.to) : null,
        holds: trial.holds,
        evidence: trial.evidence,
        blockers: trial.blockers,
        nextAction: trial.nextAction
      })),
      claims: this.claimsView().map(claim => ({
        voucher: claim.voucher,
        amount: claim.amount,
        basisKind: claim.basisKind,
        effectiveBasedOn: claim.effectiveBasedOn,
        status: claim.status,
        proven: claim.proven,
        disputed: claim.disputed,
        retained: claim.retained,
        replacement: claim.replacement,
        alternatives: claim.alternatives,
        action: claim.action,
        impact: claim.impact
      }))
    }
  }
}
