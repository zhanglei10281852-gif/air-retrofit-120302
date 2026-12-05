// 把现场资料与设备来件整理成服务内部模型；解析时不做业务判断，只标注来源。

import { loadInputs } from '../inspect-inputs.mjs'
import { validRange } from './time.mjs'

const RANGE_TYPES = ['output', 'pBar', 'flow', 'stationKw']

function range(value, label) {
  const pair = Array.isArray(value) ? value : [value, value]
  if (pair.length !== 2 || !pair.every(number => typeof number === 'number' && Number.isFinite(number))) {
    throw new Error(`${label} 须为数值或 [低, 高]`)
  }
  const [lo, hi] = pair[0] <= pair[1] ? pair : [pair[1], pair[0]]
  return { lo, hi, mid: (lo + hi) / 2, width: hi - lo }
}

function valveFor(device) {
  if (/^V[A-Z]$/.test(device)) return device.slice(1)
  if (/^[A-Z]$/.test(device)) return device
  return null
}

function normalizeMeasure(event) {
  const payload = event.payload
  for (const [index, key] of RANGE_TYPES.entries()) {
    if (!(key in payload)) throw new Error(`measure ${payload.id ?? index} 缺少 ${key}`)
  }
  if (!validRange(payload.from, payload.to)) throw new Error(`measure ${payload.id ?? index} 区间错误`)
  const values = {}
  for (const key of RANGE_TYPES) values[key] = range(payload[key], `measure ${payload.id ?? index}.${key}`)
  return {
    kind: 'measure',
    seq: event.seq,
    receivedAt: event.receivedAt,
    device: event.device,
    branch: valveFor(event.device),
    id: String(payload.id),
    replaces: payload.replaces ? String(payload.replaces) : null,
    from: payload.from,
    to: payload.to,
    durationS: payload.to - payload.from,
    mode: String(payload.mode),
    output: values.output,
    pBar: values.pBar,
    flow: values.flow,
    stationKw: values.stationKw,
    dewpointMarginC: payload.dewpointMarginC
  }
}

function normalizeEvent(event, index) {
  const payload = event.payload ?? {}
  const base = {
    seq: index,
    receivedAt: event.receivedAt,
    device: event.device,
    type: event.type,
    branch: valveFor(event.device)
  }
  switch (event.type) {
    case 'measure':
      return normalizeMeasure({ ...base, payload })
    case 'isolate':
    case 'position':
      return {
        ...base,
        kind: 'valve',
        action: event.type,
        job: payload.job ?? null,
        state: payload.state,
        at: payload.at
      }
    case 'run':
      return { ...base, kind: 'run', job: payload.job, status: payload.status, at: payload.at }
    case 'claim':
      return {
        ...base,
        kind: 'claim',
        voucher: String(payload.voucher),
        basedOn: String(payload.basedOn),
        amount: payload.amount,
        state: payload.state,
        at: payload.at
      }
    default:
      return { ...base, kind: 'unknown' }
  }
}

export function normalize(inputs) {
  const { site, events } = inputs
  const issues = []
  const normalized = events.map(normalizeEvent).filter(item => item.kind !== 'unknown')
  const measures = normalized.filter(item => item.kind === 'measure')
  const valveEvents = normalized.filter(item => item.kind === 'valve')
  const runs = normalized.filter(item => item.kind === 'run')
  const claims = normalized.filter(item => item.kind === 'claim')

  for (const branch of Object.keys(site.branches)) {
    if (!site.branches[branch].path?.length) issues.push(`支路 ${branch} 缺少取压路径`)
  }
  for (const measure of measures) {
    if (!measure.branch) issues.push(`来件 ${measure.id} 的设备 ${measure.device} 无法对应支路`)
    if (measure.durationS < site.contract.minimumComparableS) {
      issues.push(`来件 ${measure.id} 仅 ${measure.durationS}s，低于正式对照 ${site.contract.minimumComparableS}s`)
    }
    if (measure.dewpointMarginC < site.trunk.minDewpointMarginC) {
      issues.push(`来件 ${measure.id} 露点余量 ${measure.dewpointMarginC}C 低于保护值`)
    }
  }
  for (const claim of claims) {
    if (!measures.some(measure => measure.id === claim.basedOn)) {
      issues.push(`额度 ${claim.voucher} 引用的 ${claim.basedOn} 不在来件中`)
    }
  }
  return {
    site,
    trunk: site.trunk,
    contract: site.contract,
    branches: site.branches,
    jobs: site.jobs,
    measures,
    valveEvents,
    runs,
    claims,
    events: normalized,
    issues
  }
}

export async function loadScenario(directory) {
  return normalize(await loadInputs(directory))
}

// 有效来件：同 id 的重送保留原记录；replaces 指向的记录不删除，只标注被替代。
export function effectiveMeasures(measures) {
  const byId = new Map()
  const duplicates = []
  for (const measure of measures) {
    const known = byId.get(measure.id)
    if (known) duplicates.push({ id: measure.id, seq: measure.seq })
    if (!known || measure.seq > known.seq) byId.set(measure.id, measure)
  }
  const replacementOf = new Map()
  for (const measure of byId.values()) {
    if (measure.replaces && byId.has(measure.replaces)) {
      replacementOf.set(measure.replaces, measure)
    }
  }
  return { byId, duplicates, replacementOf }
}

// 修前基准统一口径：同支路、核定模式、时间更早，且自身观测达到最低对照时长。
// 太短的来件（如 short8 的 14s）只能作证据，不能当基准。
export function pickBaseline(measures, measure, contract, replacementOf = new Map()) {
  return [...measures]
    .filter(item => item.id !== measure.id
      && !replacementOf.has(item.id)
      && item.branch === measure.branch
      && item.mode === contract.refMode
      && item.from < measure.from
      && (item.to - item.from) >= contract.minimumComparableS)
    .sort((a, b) => b.to - a.to || a.seq - b.seq)[0] ?? null
}

