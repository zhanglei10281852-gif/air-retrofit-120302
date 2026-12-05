// 本地 HTTP 服务：读取现场资料，提供审计、试验控制、预约和额度处置接口。
// 安全相关动作只在内存中的模拟站生效，绝不写回 inputs/ 或 git。

import { createServer } from 'node:http'
import { loadScenario } from './model.mjs'
import { Audit } from './engine.mjs'
import { Workbook } from './workbook.mjs'
import { fmtWindow } from './time.mjs'

const PORT = Number(process.env.PORT ?? 8080)

function send(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  response.end(JSON.stringify(value, null, 2))
}

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

function trialView(trial) {
  return {
    job: trial.jobId,
    branch: trial.branch,
    window: fmtWindow(trial.window.from, trial.window.to),
    state: trial.state,
    allowed: trial.allowed ? fmtWindow(trial.allowed.from, trial.allowed.to) : null,
    holds: trial.holds,
    evidence: trial.evidence,
    blockers: trial.blockers,
    nextAction: trial.nextAction
  }
}

export async function createApp(directory) {
  const scenario = await loadScenario(directory)
  let workbook = new Workbook(scenario)
  let requestCounter = 0

  const audit = () => new Audit(scenario, {
    valveEvents: workbook.extraValve,
    measures: workbook.extraMeasures,
    holdReadings: workbook.holdReadings
  })

  const handlers = [
    ['GET', /^\/api\/site$/, () => [200, {
      site: scenario.site,
      issues: scenario.issues,
      simulatedOnly: workbook.simulatedOnly
    }]],
    ['GET', /^\/api\/audit$/, () => [200, {
      ...audit().summary(),
      appointments: workbook.appointments,
      dispositions: workbook.dispositions ?? []
    }]],
    ['GET', /^\/api\/trials$/, () => [200, {
      trials: workbook.trials().map(trialView)
    }]],
    ['POST', /^\/api\/trials\/([^/]+)\/report$/, ([job], body) => {
      const branch = body.branch ?? scenario.site.jobs[job]?.branch
      if (!branch) return [400, { error: '缺少 branch，无法对应阀位' }]
      return [200, workbook.reportValve({
        branch,
        job,
        state: body.state,
        at: body.at,
        device: body.device,
        source: body.source ?? 'simulation'
      })]
    }],
    ['POST', /^\/api\/trials\/([^/]+)\/control$/, ([job], body) => {
      const result = workbook.control(job, body.action, body)
      return [result.ok ? 200 : 409, result]
    }],
    ['GET', /^\/api\/trials\/([^/]+)\/settle$/, ([job]) => {
      const result = workbook.settle(job)
      return [result.ok ? 200 : 409, result]
    }],
    ['POST', /^\/api\/hold-pressure$/, (_params, body) => {
      if (!body.job || typeof body.bar !== 'number') return [400, { error: '需要 job 与数值 bar' }]
      return [200, workbook.reportHoldPressure(body)]
    }],
    ['GET', /^\/api\/appointments\/free$/, (_params, _body, query) => {
      const from = Number(query.from ?? 0)
      const to = Number(query.to ?? 300)
      return [200, workbook.planAppointment(from, to)]
    }],
    ['POST', /^\/api\/appointments$/, (_params, body) => {
      const result = workbook.bookAppointment(body.from, body.to)
      return [result.booked ? 201 : 409, result]
    }],
    ['POST', /^\/api\/claims\/dispose$/, (_params, body) => {
      const result = workbook.disposeClaim(body)
      return [result.ok ? 200 : 409, result]
    }],
    ['POST', /^\/api\/parts$/, (_params, body) => {
      const result = audit().admitPart(body)
      return [result.accepted ? 201 : 409, result]
    }],
    ['GET', /^\/api\/state$/, () => [200, {
      valveReports: workbook.extraValve,
      measures: workbook.extraMeasures,
      appointments: workbook.appointments,
      dispositions: workbook.dispositions ?? [],
      log: workbook.log
    }]],
    ['POST', /^\/api\/reset$/, () => {
      workbook = new Workbook(scenario)
      return [200, { reset: true }]
    }]
  ]

  async function handle(request) {
    const url = new URL(request.url, 'http://localhost')
    const query = Object.fromEntries(url.searchParams)
    const entry = handlers.find(([method, pattern]) => method === request.method && pattern.test(url.pathname))
    if (!entry) return [404, { error: 'not found', path: url.pathname, method: request.method }]
    const [, pattern, handler] = entry
    const params = url.pathname.match(pattern).slice(1).map(decodeURIComponent)
    const body = request.method === 'POST' ? await readBody(request) : {}
    requestCounter += 1
    return handler(params, body, query)
  }

  const server = createServer(async (request, response) => {
    try {
      const [status, value] = await handle(request)
      send(response, status, value)
    } catch (error) {
      send(response, 500, { error: error.message })
    }
  })

  return {
    server,
    scenario,
    get workbook() { return workbook },
    get requests() { return requestCounter }
  }
}

if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  const { server } = await createApp()
  server.listen(PORT, () => {
    console.log(`空压支路服务：http://localhost:${PORT}`)
  })
}
