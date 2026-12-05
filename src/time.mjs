// 场景时间轴：数据里的 at / from / to / receivedAt 都是场景起点起的秒。

export function isIntSecond(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function validRange(from, to) {
  return isIntSecond(from) && isIntSecond(to) && to > from
}

export function fmtSecond(second) {
  return `T+${String(second).padStart(3, '0')}s`
}

export function fmtWindow(from, to) {
  return `${fmtSecond(from)}–${fmtSecond(to)}`
}

// 稳态区间：与 site.json 的 settleS / isolationS 对齐，保证对照不会落在瞬态里。
export function settledRange(from, to, settleS) {
  if (!validRange(from, to)) return null
  const start = from + Math.max(0, settleS)
  if (start >= to) return null
  return { from: start, to }
}


