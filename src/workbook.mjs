// 作业状态机：现场回报、模拟阀位动作、试验推进与维修预约。
// 安全相关交互只在模拟站完成——本模块只把动作写进内存副本，不修改 inputs/。

import { fmtWindow } from './time.mjs'
import { assessSchedule, appointmentFits, freeSlots } from './valves.mjs'
import { assessPair } from './compare.mjs'
import { effectiveMeasures, pickBaseline } from './model.mjs'
import { Audit } from './engine.mjs'

export class Workbook {
  constructor(scenario, options = {}) {
    this.scenario = scenario
    this.site = scenario.site
    this.now = options.now ?? 0
    this.simulatedOnly = options.simulatedOnly ?? true
    this.extraValve = options.valveEvents ? [...options.valveEvents] : []
    this.extraMeasures = options.measures ? [...options.measures] : []

    this.holdReadings = options.holdReadings ? [...options.holdReadings] : []
    this.trialRuns = {}
    this.abandoned = []
    this.appointments = []
    this.log = []
  }

  get valveEvents() {
    return [...this.scenario.valveEvents, ...this.extraValve]
  }

  get measures() {
    return [...this.scenario.measures, ...this.extraMeasures]
  }

  trials() {
    return assessSchedule(this.site, {
      site: this.site,
      valveEvents: this.valveEvents,
      measures: this.measures,
      holdReadings: this.holdReadings
    })
  }

  // 现场设备或模拟站回报阀位。simulate 必须显式打开，且不落到真实资料。
  reportValve({ branch, state, at, job = null, device, source = 'simulation' }) {
    if (source !== 'simulation' && this.simulatedOnly) {
      return { accepted: false, reasons: ['安全相关动作只接受模拟站回报'] }
    }
    const record = {
      seq: this.valveEvents.length,
      receivedAt: at,
      device: device ?? `V${branch}`,
      type: 'position',
      branch,
      job,
      state,
      at,
      simulated: source === 'simulation',
      kind: 'valve',
      action: 'position'
    }
    this.extraValve.push(record)
    this.log.push({ at, kind: 'valve-report', branch, state, job, simulated: record.simulated })
    return { accepted: true, record }
  }

  reportHoldPressure({ job, bar, at, simulated = true }) {
    const reading = { job, bar, at, simulated }
    this.holdReadings.push(reading)
    this.log.push({ at, kind: 'hold-pressure', job, bar, simulated })
    return { accepted: true, reading }
  }

  recordMeasure(payload, source = 'simulation') {
    const device = payload.device ?? payload.branch
    const measure = {
      kind: 'measure',
      seq: this.measures.length,
      receivedAt: payload.receivedAt ?? payload.to,
      device,
      branch: payload.branch,
      id: payload.id,
      replaces: payload.replaces ?? null,
      from: payload.from,
      to: payload.to,
      durationS: payload.to - payload.from,
      mode: payload.mode,
      output: { lo: payload.output[0], hi: payload.output[1], mid: (payload.output[0] + payload.output[1]) / 2, width: payload.output[1] - payload.output[0] },
      pBar: { lo: payload.pBar[0], hi: payload.pBar[1], mid: (payload.pBar[0] + payload.pBar[1]) / 2, width: payload.pBar[1] - payload.pBar[0] },
      flow: { lo: payload.flow[0], hi: payload.flow[1], mid: (payload.flow[0] + payload.flow[1]) / 2, width: payload.flow[1] - payload.flow[0] },
      stationKw: { lo: payload.stationKw[0], hi: payload.stationKw[1], mid: (payload.stationKw[0] + payload.stationKw[1]) / 2, width: payload.stationKw[1] - payload.stationKw[0] },
      dewpointMarginC: payload.dewpointMarginC,
      simulated: source === 'simulation'
    }
    this.extraMeasures.push(measure)
    this.log.push({ at: measure.to, kind: 'measure', id: measure.id, simulated: measure.simulated })
    return { accepted: true, measure }
  }

  // 试验控制：begin 必须由实测 closed-confirmed 支撑，采样中遇到阀位变化立即中止。
  // 控制端只依据当前台账里已收到的回报，不回看未来状态。
  control(jobId, action, payload = {}) {
    if (action === 'dispose-claim') return this.disposeClaim(payload)
    const trial = this.trials().find(item => item.jobId === jobId)
    if (!trial) return { ok: false, reasons: [`没有试验 ${jobId}`] }
    const run = this.trialRuns[jobId] ??= { state: 'idle', startedAt: null, endedAt: null, history: [] }
    const at = payload.at ?? this.now
    const enter = (state, reason) => {
      const previous = run.state
      run.state = state
      run.history.push({ at, from: previous, to: state, reason })
      this.log.push({ at, kind: 'trial', job: jobId, action, from: previous, to: state, reason })
      return { ok: true, jobId, state, previous, reason, at, trial }
    }

    switch (action) {
      case 'status':
        return { ok: true, jobId, state: run.state, trial, run }
      case 'arm': {
        if (run.state !== 'idle' && run.state !== 'review') {
          return { ok: false, reasons: [`当前状态 ${run.state} 不能重新布防`] }
        }
        if (trial.state !== 'ready') {
          return { ok: false, reasons: [`控制端不允许：${trial.state}`, ...trial.evidence, ...trial.blockers] }
        }
        if (at >= trial.allowed.to) {
          return { ok: false, reasons: ['已超出控制端允许的隔离段'] }
        }
        return enter('armed', `已允许 ${fmtWindow(trial.allowed.from, trial.allowed.to)} 内短时隔离`)
      }
      case 'begin': {
        if (run.state !== 'armed') return { ok: false, reasons: [`布防后才可开始采样（当前 ${run.state}）`] }
        const latest = latestValveState(this.valveEvents, trial.branch, at)
        if (!latest || latest.state !== 'closed-confirmed') {
          return {
            ok: false,
            reasons: ['实测阀位不是 closed-confirmed，不能开始采样；moving 不能当关闭'],
            latest
          }
        }
        if (at < trial.allowed.from || at > trial.allowed.to) {
          return { ok: false, reasons: [`采样时刻不在允许段 ${fmtWindow(trial.allowed.from, trial.allowed.to)} 内`] }
        }
        run.startedAt = at
        return enter('sampling', '阀位已确认关闭，开始连续采样')
      }
      case 'sample': {
        if (run.state !== 'sampling') return { ok: false, reasons: ['尚未开始采样'] }
        const latest = latestValveState(this.valveEvents, trial.branch, at)
        if (!latest || latest.state !== 'closed-confirmed') {
          run.endedAt = at
          enter('review', `采样中阀位变为 ${latest?.state ?? '无回报'}，中止并转现场复核`)
          return {
            ok: false,
            state: run.state,
            reasons: [`采样期间阀位 ${latest?.state ?? '缺失'}，该段不能当作修复效果`],
            trial: this.trials().find(item => item.jobId === jobId)
          }
        }
        const sample = {
          id: payload.id ?? `${jobId}-sample-${run.history.length}`,
          from: payload.from,
          to: payload.to,
          mode: payload.mode ?? this.site.contract.refMode,
          output: payload.output,
          pBar: payload.pBar,
          flow: payload.flow,
          stationKw: payload.stationKw,
          dewpointMarginC: payload.dewpointMarginC
        }
        this.recordMeasure({ ...sample, branch: trial.branch, device: trial.branch }, 'simulation')
        return { ok: true, jobId, state: run.state, sampleId: sample.id }
      }
      case 'finish': {
        if (run.state !== 'sampling') return { ok: false, reasons: ['尚未开始采样'] }
        run.endedAt = at
        return enter('done', '采样结束，等待对照结算')
      }
      case 'simulate-isolation':
        return this.simulateIsolation(jobId, payload)

      case 'abort':
        run.endedAt = at
        this.abandoned.push(jobId)
        return enter('review', payload.reason ?? '现场要求中止，试验时段释放给维修')

      default:
        return { ok: false, reasons: [`未知动作 ${action}`] }
    }
  }

  // 额度处置：保留可证明部分，把不确定份额放到有计量的替代工况，或修订后改约补测。
  disposeClaim({ voucher, mode = 'replacement', from, to, unused }) {
    const audit = new Audit(this.scenario, {
      valveEvents: this.extraValve,
      measures: this.extraMeasures,
      holdReadings: this.holdReadings
    })
    const claim = audit.claimsView().find(item => item.voucher === voucher)
    if (!claim) return { ok: false, reasons: [`没有额度 ${voucher}`] }
    const record = { voucher, mode, proven: claim.proven, disputed: claim.disputed }
    if (mode === 'replacement') {
      const slot = claim.alternatives.find(item => item.from >= (from ?? -Infinity) && item.to <= (to ?? Infinity))
        ?? claim.alternatives[0]
      if (!slot) return { ok: false, reasons: ['没有可用的有计量替代工况'] }
      record.moved = claim.disputed
      record.to = { from: slot.from, to: slot.to, window: slot.window }
      record.note = `保留 ${claim.proven} 可证明份额；${claim.disputed} 转 ${slot.window} 替代工况计量`
    } else if (mode === 'revise') {
      record.unused = unused ?? claim.disputed
      record.note = `保留 ${claim.proven} 可证明份额；修订未使用 ${record.unused} 份额后改约现场补测`
      record.appointment = this.planAppointment(from ?? 196, to ?? 233)
    } else {
      return { ok: false, reasons: [`未知处置方式 ${mode}`] }
    }
    this.dispositions ??= []
    this.dispositions.push(record)
    this.log.push({ at: this.now, kind: 'disposition', ...record })
    return { ok: true, disposition: record }
  }

  // 关闭/开启阀门的动作只写入模拟站副本；真实资料不被改写。
  simulateIsolation(jobId, { closeAt, openAt, branch }) {
    const trial = this.trials().find(item => item.jobId === jobId)
    if (!trial) return { ok: false, reasons: [`没有试验 ${jobId}`] }
    const result = []
    if (closeAt !== undefined) {
      result.push(this.reportValve({ branch: branch ?? trial.branch, job: jobId, state: 'moving', at: closeAt - 2 }))
      result.push(this.reportValve({ branch: branch ?? trial.branch, job: jobId, state: 'closed-confirmed', at: closeAt }))
    }
    if (openAt !== undefined) {
      result.push(this.reportValve({ branch: branch ?? trial.branch, job: jobId, state: 'open-confirmed', at: openAt }))
    }
    return { ok: result.every(item => item.accepted), branch: branch ?? trial.branch, reports: result }
  }

  // 试验结束后的对照：采样来件对本支路、核定模式的修前基准。
  settle(jobId) {
    const measures = this.measures
    const effective = effectiveMeasures(measures)
    const sampleIds = [...effective.byId.keys()].filter(id => id.startsWith(`${jobId}-sample-`))
    if (!sampleIds.length) return { ok: false, reasons: [`试验 ${jobId} 还没有采样来件`] }
    const sample = effective.byId.get(sampleIds.at(-1))
    const base = pickBaseline([...effective.byId.values()], sample, this.site.contract, effective.replacementOf)
    if (!base) return { ok: false, reasons: [`支路 ${sample.branch} 没有达到对照时长的修前基准`], sampleId: sample.id }
    const assessment = assessPair(base, sample, {
      contract: this.site.contract,
      replacementOf: effective.replacementOf
    })
    return {
      ok: assessment.kind === 'comparable',
      jobId,
      sampleId: sample.id,
      baselineId: base.id,
      assessment
    }
  }

  planAppointment(from, to) {
    const trials = this.trials()
    const options = { abandoned: new Set(this.abandoned) }
    const check = appointmentFits({ from, to }, trials, this.site, options)
    return {
      from, to, window: fmtWindow(from, to),
      ok: check.ok,
      reasons: check.reasons,
      freeSlots: freeSlots({ from, to }, trials, this.site, options).map(slot => ({ ...slot, window: fmtWindow(slot.from, slot.to) })),
      trials: trials.map(trial => ({
        job: trial.jobId, state: trial.state,
        allowed: trial.allowed ? fmtWindow(trial.allowed.from, trial.allowed.to) : null
      }))
    }
  }

  bookAppointment(from, to) {
    const plan = this.planAppointment(from, to)
    if (!plan.ok) return { booked: false, ...plan }
    const covered = plan.freeSlots.find(slot => slot.from <= from && slot.to >= to)
    if (!covered) return { booked: false, ...plan, reasons: [...plan.reasons, '请求窗口不是完整空余段'] }
    const appointment = {
      id: `M${this.appointments.length + 1}`,
      from, to, window: fmtWindow(from, to), state: 'booked',
      reason: plan.reasons.length ? plan.reasons : ['不侵占试验占用，也不压保压承诺']
    }
    this.appointments.push(appointment)
    this.log.push({ at: this.now, kind: 'appointment', id: appointment.id, window: appointment.window })
    return { booked: true, appointment, plan }
  }
}

// 只看到当前时刻为止的最近一次阀位回报；不能用未来回报替过去采样背书。
// 最近一次若是 fault / stuck / half-open，前面已确认的关闭不再有效。
function latestValveState(valveEvents, branch, at) {
  const events = valveEvents
    .filter(event => event.branch === branch || event.device === `V${branch}`)
    .filter(event => event.at <= at)
    .sort((a, b) => a.at - b.at || a.seq - b.seq)
  return events.at(-1) ?? null
}
