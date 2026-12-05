// 试验窗口判定。只认实测阀位回报：
// - moving 不等于 closed，没有 closed-confirmed 就不许采样；
// - fault / stuck / half-open 留下现场复核状态，直到后续 confirmed 回报把那次动作闭合；
// - 隔离段要扣掉此前试验已占用的时段，带压承诺支路要按实测压力核实；
// - 露点余量不足时不允许继续该段试验。

import { fmtWindow } from './time.mjs'

const HARD_STOP = new Set(['fault', 'stuck', 'half-open'])
const CONFIRMED = new Set(['closed-confirmed', 'open-confirmed'])

export function trialJobs(site) {
  return Object.entries(site.jobs ?? {})
    .filter(([, job]) => job.earliest !== undefined && job.latest !== undefined && job.steadyS > 0)
    .map(([id, job]) => ({ id, ...job }))
    .sort((a, b) => a.earliest - b.earliest)
}

export function holdJobs(site) {
  return Object.entries(site.jobs ?? {})
    .filter(([, job]) => job.mustHold)
    .map(([id, job]) => ({ id, ...job }))
}

export function valveTimeline(valveEvents, branch) {
  return [...valveEvents]
    .filter(event => event.branch === branch || event.device === `V${branch}`)
    .sort((a, b) => a.at - b.at || a.seq - b.seq)
}

function nextConfirmed(events, index) {
  for (let cursor = index + 1; cursor < events.length; cursor += 1) {
    if (CONFIRMED.has(events[cursor].state)) return events[cursor]
  }
  return null
}

// closed-confirmed 开始一段隔离，open-confirmed 或硬停结束。上一段尚未结束时又见 moving，
// 说明阀门在尝试关闭过程中被扰动，该段作废并留给现场复核。
export function isolationEpisodes(events) {
  const episodes = []
  let current = null
  for (const event of events) {
    if (event.state === 'moving') {
      if (current && current.closedAt === null) {
        current.disturbedAt = event.at
      } else if (!current) {
        current = { movingAt: event.at, closedAt: null, openAt: null, stopAt: null }
      }
      continue
    }
    if (event.state === 'closed-confirmed') {
      if (!current) current = { movingAt: null, closedAt: null, openAt: null, stopAt: null }
      current.closedAt = event.at
      continue
    }
    if (event.state === 'open-confirmed' || HARD_STOP.has(event.state)) {
      if (current) {
        if (event.state === 'open-confirmed') current.openAt = event.at
        else current.stopAt = event.at
        episodes.push(current)
        current = null
      }
      continue
    }
  }
  if (current) episodes.push(current)
  return episodes
}

export function holdConstraints(site, branch, from, to) {
  return holdJobs(site)
    .filter(job => job.branch !== branch && job.mustHold[0] < to && job.mustHold[1] > from)
    .map(job => ({ ...job, overlap: { from: Math.max(from, job.mustHold[0]), to: Math.min(to, job.mustHold[1]) } }))
}

function subtract(segments, busy) {
  let result = segments
  for (const block of busy) {
    const next = []
    for (const segment of result) {
      if (block.to <= segment.from || block.from >= segment.to) {
        next.push(segment)
        continue
      }
      if (block.from > segment.from) next.push({ from: segment.from, to: block.from })
      if (block.to < segment.to) next.push({ from: block.to, to: segment.to })
    }
    result = next
  }
  return result
}

function confirmedHoldReadings(readings, jobId, from, to) {
  return readings.filter(reading => reading.job === jobId
    && typeof reading.bar === 'number'
    && reading.at >= from - 30 && reading.at <= to)
}

// 单个试验。ctx.busy 是此前试验已占用的隔离段；ctx.abandoned 是控制端明确放弃的试验。
export function assessTrial(job, ctx) {
  const { site, valveEvents = [], measures = [], holdReadings = [], busy = [] } = ctx
  const settleS = site.trunk.settleS
  const isolationS = site.trunk.isolationS
  const window = { from: job.earliest, to: job.latest }
  const branch = job.branch
  const timeline = valveTimeline(valveEvents, branch).filter(event => event.at <= window.to)
  // 窗口内的事件决定这段试验；窗口之前只取最近状态作为进入状态。
  const windowEvents = timeline.filter(event => event.at >= window.from)
  const entry = timeline.filter(event => event.at < window.from).at(-1) ?? null
  const evidence = []
  const blockers = []
  let state

  if (window.to <= window.from) {
    return {
      jobId: job.id, branch, window, state: 'blocked', allowed: null, requiredS: job.steadyS,
      isolationS, holds: [], evidence: [], blockers: ['试验窗口无效'],
      valveReport: [], nextAction: '先修正试验窗口'
    }
  }

  // 硬停：每一次都要留下现场复核的痕迹。后续若又出现 closed-confirmed，视为被纠正；
  // 否则看一次 open-confirmed 判定为未闭合；两者都没有则为未解决。
  const stops = windowEvents
    .map((event, index) => {
      const rest = windowEvents.slice(index + 1)
      const nextClosed = rest.find(next => next.state === 'closed-confirmed') ?? null
      const nextOpen = rest.find(next => next.state === 'open-confirmed') ?? null
      return { event, nextClosed, nextOpen }
    })
    .filter(({ event }) => HARD_STOP.has(event.state))
  const unresolved = stops.filter(({ nextClosed }) => nextClosed === null)
  for (const { event, nextClosed, nextOpen } of stops) {
    if (event.state === 'half-open') {
      evidence.push(`阀 V${branch} 在 T+${event.at}s 回报 half-open，支路仍在用气；此时较低压力不能当修复效果`)
    } else if (nextClosed) {
      evidence.push(`阀 V${branch} 在 T+${event.at}s 回报 ${event.state}；T+${nextClosed.at}s 重新确认关闭前，该段不作有效隔离`)
    } else if (nextOpen) {
      evidence.push(`阀 V${branch} 在 T+${event.at}s 回报 ${event.state}，T+${nextOpen.at}s 才确认开启；中间段没有关闭确认，需现场复核`)
    } else {
      evidence.push(`阀 V${branch} 在 T+${event.at}s 回报 ${event.state}，尚未有 closed-confirmed 闭合，需现场复核`)
    }
  }

  // 只 moving 而从未 closed-confirmed：不能当作关闭。
  const moves = windowEvents
    .map((event, index) => ({ event, next: nextConfirmed(windowEvents, index) }))
    .filter(({ event, next }) => event.state === 'moving' && (!next || next.state !== 'closed-confirmed'))
  const closingMoves = windowEvents
    .map((event, index) => ({ event, next: nextConfirmed(windowEvents, index) }))
    .filter(({ event, next }) => event.state === 'moving' && next && next.state === 'closed-confirmed')
  if (moves.length) {
    evidence.push(`阀 V${branch} 在 T+${moves[0].event.at}s 只回报 moving，没有 closed-confirmed`)
  }
  if (closingMoves.length) {
    evidence.push(`阀 V${branch} 的关闭动作 T+${closingMoves[0].event.at}s 起，至 T+${closingMoves[0].next.at}s 闭合并经 settle 后才可采样`)
  }
  if (entry && HARD_STOP.has(entry.state)) {
    evidence.push(`窗口开始时阀 V${branch} 处于 ${entry.state}（T+${entry.at}s），先要现场确认`)
  }

  const episodes = isolationEpisodes(timeline)
  let candidates = []
  for (const episode of episodes) {
    // 被硬停截断的隔离段不能再当有效隔离；必须重新 closed-confirmed。
    if (episode.closedAt === null || episode.stopAt !== null) continue
    const from = Math.max(window.from, episode.closedAt + settleS)
    // open 后该支路恢复用气，采样段只能是 closed→open 之间的那一段。
    if (episode.openAt !== null && episode.openAt <= from) continue
    // 隔离段止于确认开启；闸阀行程已结束，不必等 settle。
    const to = Math.min(window.to, episode.openAt ?? window.to)
    if (to > from) candidates.push({ from, to, closedAt: episode.closedAt, openAt: episode.openAt })
  }
  candidates = candidates.filter(segment => segment.to - segment.from >= job.steadyS
    && segment.to - segment.from >= isolationS)
  // 同一支路上，前一场试验占用的隔离段要让给后者；这里只从候选段里扣除。
  const available = subtract(candidates.map(segment => ({ from: segment.from, to: segment.to })), busy)
    .filter(segment => segment.from >= window.from && segment.to <= window.to)

  // 保压：与试验段重叠的带压承诺必须交给控制端的实测压力核实。
  const holds = holdConstraints(site, branch, window.from, window.to)
  const holdCheck = holds.map(hold => {
    const overlapping = candidates.some(segment => segment.from < hold.overlap.to && segment.to > hold.overlap.from)
    const readings = confirmedHoldReadings(holdReadings, hold.id, window.from, window.to)
    const okReading = readings.find(reading => reading.bar >= hold.floorBar)
    return {
      job: hold.id,
      branch: hold.branch,
      mustHold: hold.mustHold,
      floorBar: hold.floorBar,
      overlap: hold.overlap,
      overlapping,
      verification: okReading ? 'measured' : readings.length ? 'measured-below-floor' : 'not-measured',
      readings: readings.map(reading => ({ at: reading.at, bar: reading.bar }))
    }
  })

  let allowed = null
  let unresolvedHold = false
  for (const segment of available) {
    const touched = holdCheck.filter(hold => hold.overlapping
      && segment.from < hold.overlap.to && segment.to > hold.overlap.from)
    const blockedHold = touched.find(hold => hold.verification !== 'measured')
    if (blockedHold) {
      unresolvedHold = blockedHold.job
      continue
    }
    allowed = segment
    break
  }

  // 露点保护：窗口内同支路来件露点余量不足，就不能继续这段试验。
  for (const measure of measures) {
    if (measure.branch !== branch) continue
    if (measure.from < window.to && measure.to > window.from
      && measure.dewpointMarginC < site.trunk.minDewpointMarginC) {
      blockers.push(`来件 ${measure.id} 露点余量 ${measure.dewpointMarginC}C，低于保护值 ${site.trunk.minDewpointMarginC}C`)
    }
  }
  // 保压实测低于承诺：立即停止。
  for (const hold of holdCheck) {
    const below = hold.readings.find(reading => reading.bar < hold.floorBar)
    if (below) blockers.push(`保压支路 ${hold.job} 实测 ${below.bar} bar（T+${below.at}s），低于承诺 ${hold.floorBar} bar`)
  }

  // 优先级：未闭合的硬停/半开 → 现场复核；露点或保压越限 → 阻断；
  // 确认关闭且有完整可占段 → 可做；只有保压未核实 → 等控制端；其余无可占段。
  const completed = episodes.some(episode => episode.closedAt !== null
    && episode.openAt !== null
    && episode.openAt >= window.from
    && episode.openAt <= window.to
    && episode.stopAt === null)
  const unresolvedHard = unresolved.some(({ event }) => event.state !== 'half-open')
  const unresolvedHalf = unresolved.some(({ event }) => event.state === 'half-open')
  if (completed && allowed && !blockers.length) state = 'completed'
  else if (unresolvedHard) state = 'field-review'
  else if (blockers.length) state = 'blocked'
  else if (allowed) state = 'ready'
  else if (unresolvedHold) state = 'needs-hold-check'
  else if (unresolvedHalf) state = 'field-review'
  else if (stops.length || moves.length) state = 'field-review'
  else state = 'blocked'

  if (!available.length && !unresolvedHard && !blockers.length && !unresolvedHold) {
    blockers.push(`窗口内没有可用的 closed-confirmed 隔离（需 ${job.steadyS}s 稳态、${isolationS}s 隔离）`)
  }

  const nextAction = state === 'completed'
    ? `本次窗口 ${fmtWindow(allowed.from, allowed.to)} 已闭合，可把后续时段让给维修`
    : state === 'ready'
      ? `可在 ${fmtWindow(allowed.from, allowed.to)} 内短时隔离并连续采 ${job.steadyS}s；结束前回报 open-confirmed`
      : state === 'field-review'
      ? '先让现场复核阀位并回报 confirmed 状态；未确认前不继续该段试验'
      : state === 'needs-hold-check'
        ? `等控制端给出 ${unresolvedHold} 的实测压力且不低于承诺后再继续`
        : blockers[0] ?? '当前窗口没有可用隔离'

  return {
    jobId: job.id,
    branch,
    window,
    state,
    allowed,
    requiredS: job.steadyS,
    isolationS,
    holds: holdCheck,
    evidence,
    blockers,
    entryState: entry ? { at: entry.at, state: entry.state } : null,
    valveReport: timeline.map(event => ({
      at: event.at, state: event.state, device: event.device, simulated: Boolean(event.simulated)
    })),
    nextAction
  }
}

// 按窗口先后串行安排试验：后一场不能借用前一场已占用的隔离段。
export function assessSchedule(site, ctx) {
  const busy = []
  const results = []
  for (const job of trialJobs(site)) {
    const result = assessTrial(job, { ...ctx, busy })
    results.push(result)
    if (result.allowed) busy.push(result.allowed)
  }
  return results
}

// 下一场维修可否使用某段：不借用试验尚未解锁的时段，也不压保压承诺。
export function appointmentFits(appointment, trials, site, { abandoned = new Set() } = {}) {
  const reasons = []
  if (appointment.to <= appointment.from) reasons.push('预约窗口无效')
  for (const trial of trials) {
    if (abandoned.has(trial.jobId)) continue
    if (trial.state === 'completed') continue
    if (trial.allowed) {
      if (appointment.from < trial.allowed.to && appointment.to > trial.allowed.from) {
        reasons.push(`与试验 ${trial.jobId} 已占用的 ${fmtWindow(trial.allowed.from, trial.allowed.to)} 重叠`)
      }
      continue
    }
    if (appointment.from < trial.window.to && appointment.to > trial.window.from) {
      reasons.push(`试验 ${trial.jobId} 未解锁（${trial.state}），窗口 ${fmtWindow(trial.window.from, trial.window.to)} 不能借用`)
    }
  }
  for (const hold of holdJobs(site)) {
    if (appointment.from < hold.mustHold[1] && appointment.to > hold.mustHold[0]) {
      reasons.push(`压在 ${hold.id} 带压承诺 ${fmtWindow(hold.mustHold[0], hold.mustHold[1])} 上`)
    }
  }
  return { ok: reasons.length === 0, reasons }
}

export function freeSlots(window, trials, site, { abandoned = new Set() } = {}) {
  const busy = []
  for (const trial of trials) {
    if (abandoned.has(trial.jobId) || trial.state === 'completed') continue
    busy.push(trial.allowed ?? trial.window)
  }
  for (const hold of holdJobs(site)) busy.push({ from: hold.mustHold[0], to: hold.mustHold[1] })
  const free = []
  let cursor = window.from
  for (const slot of busy.sort((a, b) => a.from - b.from)) {
    if (slot.from > cursor) free.push({ from: cursor, to: Math.min(window.to, slot.from) })
    cursor = Math.max(cursor, slot.to)
  }
  if (cursor < window.to) free.push({ from: cursor, to: window.to })
  return free.filter(slot => slot.to > slot.from)
}
