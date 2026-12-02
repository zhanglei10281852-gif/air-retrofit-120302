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

现有测试检查载荷读取、备用目录及坏记录提示。设备动作由本地合成数据和仿真定义。
