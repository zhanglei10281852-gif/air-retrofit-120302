// CLI 演示：从原始资料出发，走一遍审计、试验、额度复核、预约和额度处置。
import { loadScenario } from '../src/model.mjs'
import { Audit } from '../src/engine.mjs'
import { Workbook } from '../src/workbook.mjs'
import { fmtWindow } from '../src/time.mjs'

const scenario = await loadScenario()
const audit = new Audit(scenario)
const workbook = new Workbook(scenario)

section('一、原始审计')
print(audit.summary())

section('二、额度复核：一班换成另一班后工况不等价')
for (const claim of audit.claimsView()) {
  console.log(`${claim.voucher} 金额 ${claim.amount}；可证明 ${claim.proven}，争议 ${claim.disputed}；${claim.action}`)
  for (const impact of claim.impact) console.log('  影响：', impact.window, impact.note)
}

section('三、试验窗口：带压承诺与阀位回报')
for (const trial of workbook.trials()) {
  console.log(`${trial.jobId}（支路 ${trial.branch}）${fmtWindow(trial.window.from, trial.window.to)} → ${trial.state}`)
  for (const evidence of trial.evidence) console.log('  证据：', evidence)
  for (const blocker of trial.blockers) console.log('  阻断：', blocker)
  console.log('  下一步：', trial.nextAction)
}

section('四、补现场回报后解锁 T8（保压实测 + 确认关闭）')
workbook.reportHoldPressure({ job: 'P7', bar: 6.35, at: 158 })
workbook.reportValve({ branch: 'A', job: 'T8', state: 'closed-confirmed', at: 158 })
const ready = workbook.trials().find(trial => trial.jobId === 'T8')
console.log(`T8 → ${ready.state}，允许段 ${ready.allowed ? fmtWindow(ready.allowed.from, ready.allowed.to) : '无'}`)
console.log('布防：', workbook.control('T8', 'arm', { at: 158 }).state)
console.log('开始：', workbook.control('T8', 'begin', { at: 170 }).state)
workbook.control('T8', 'sample', {
  at: 175, from: 170, to: 199,
  output: [97, 102], pBar: [6.15, 6.25], flow: [13, 14], stationKw: [23, 27], dewpointMarginC: 6
})
workbook.control('T8', 'finish', { at: 200 })
workbook.reportValve({ branch: 'A', job: 'T8', state: 'open-confirmed', at: 200 })
const settled = workbook.settle('T8')
console.log(`结算：${settled.assessment?.kind}，可证据 ${settled.assessment?.coverage?.coveredS}/${settled.assessment?.coverage?.requiredS}s`)
console.log('降耗：', settled.assessment?.saving)

section('五、下一场维修预约：不借用未解锁时段')
const plan = workbook.planAppointment(196, 233)
console.log(`预约 T+196–233：${plan.ok ? '可订' : '不可订'}`, plan.freeSlots)
console.log(workbook.bookAppointment(196, 233))

section('六、新部位 + 新班次受理')
const newAudit = new Audit(scenario, { measures: workbook.extraMeasures })
console.log(newAudit.admitPart({ partId: 'N2', branch: 'A', mode: 'production-X', measureId: 'T8-sample-2', from: 170 }))
console.log(newAudit.admitPart({ partId: 'N3', branch: 'A', mode: 'production-Y', measureId: 'T8-sample-2', from: 170 }))

function section(title) {
  console.log('\n' + title)
  console.log('-'.repeat(60))
}
function print(value) {
  console.log(JSON.stringify(value, null, 2))
}
