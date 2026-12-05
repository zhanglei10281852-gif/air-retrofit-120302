# 空压支路维修与节能核验

三条模拟空压支路提供带压试验、维修及分表计量来件。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间从场景起点按秒计算，各资料使用同一时间轴。原样保留补报与重送。

标准流量用 Nm³/min，压差与表压用 bar。露点余量是最冷支路当前温度比露点高出的摄氏度数。对照以实际模式、产量、压力、有效与稳定区段共同判定；共用站电表的差量有工况适用范围。isolate 的 moving、fault 与 open-confirmed 不可互认，工艺作业按实际保压期限办理。claim 的 amount 是已结算的合成降耗份额。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示，并覆盖对照、试验、预约、额度与 HTTP 接口。设备动作由本地合成数据和仿真定义。

## 服务

`npm start` 起本地 HTTP 服务（默认 8080，`PORT` 可改），读 `inputs/`，安全相关动作只写内存，不回写资料。

- `GET /api/site`：设备能力、场地图、共享干管与合同范围，附读取问题。
- `GET /api/audit`：来件有效集、修前修后对照、试验窗口、额度复核与影响面。
- `GET /api/trials`：三场试验的窗口、状态、保压核实与下一步。
- `POST /api/trials/:job/report`：回报阀位（moving / closed-confirmed / open-confirmed / fault / stuck / half-open）。
- `POST /api/trials/:job/control`：`arm` → `begin` → `sample` → `finish`；非法推进返回 409。
- `POST /api/trials/:job/control` 也接受 `simulate-isolation`、`abort`、`dispose-claim`。
- `POST /api/hold-pressure`：保压支路实测压力，低于承诺即阻断。
- `GET /api/trials/:job/settle`：把采样来件对到同支路、核定模式的修前基准。
- `GET /api/appointments/free?from=&to=`、`POST /api/appointments`：下一场维修的空余段与预订。
- `POST /api/claims/dispose`：额度处置，`mode` 为 `replacement`（转替代工况）或 `revise`（修订后补测）。
- `POST /api/parts`：受理新部位 / 新班次。
- `GET /api/state`、`POST /api/reset`：模拟站台账与复位。

## 走查

```sh
npm run demo
```

依次呈现：原始审计 → 额度复核 → 试验窗口 → 补现场回报后完成一次试验 → 预约被拦与改约 → 新部位受理。
