# 园区柔性用电响应演练台

将站点申报、响应承诺、现场时段、计量证据和财务结算连到同一份可恢复的本地记录。所有接口处理演练数据。用电功率和调节方向只表达合同及观测，用于本地运营复核。

## 运行

使用 Node.js 22.16 及以上和锁定的开发依赖。依赖准备好后运行：

```sh
npm test
npm run build
npm run acceptance
FLEX_ROSTER=samples/local-roster.json FLEX_DATABASE=flex-office.sqlite node dist/src/main.js
```

本地名册凭据是合成样例。服务监听 `127.0.0.1:7200`，可设置 `PORT`。HTTPS 代理及身份服务不属于此工作台的运行要求。名册定义调度、计量、站点与财务岗位。站点和计量岗位有明确的站点范围。数据保存到 SQLite，关停后使用同一路径可续办。

所有写入通过 `POST /v1/actions`，用 JSON 提交 `request`、`action` 和 `data`。所有 `/v1/` 接口均读 `Authorization: Bearer <本地凭据>`。同一操作员重复提交同一请求编号与内容将返回原回执。修改正文后需要新的请求编号。成功创建返回 201，重放返回 200。业务拒绝统一返回 `code` 和 `message`。

## 承诺与现场办理

- `site.register` 登记站点及两个方向的功率上限。 `program.configure` 设置方向、单价、容差与补报等待期。到签约时冻结方案版本。
- `resource.register` 登记资源、单时段调节上限与恢复时段；`availability.declare` 申报同一天可用窗口、双向功率和绝对调节预算。承诺包含所有站点和资源的份额。若任何部分无可用容量，整笔保留原状态。
- `POST /v1/plan-preview` 可按站点分散功率，或优先使用剩余预算较大的资源。提交预览摘要及原参数给 `plan.accept`，系统重新核验未被抢占的容量。也可以使用 `bid.reserve` 明确分配。
- `restriction.record` 和 `restriction.end` 登记现场限制及实际恢复。限制造成风险后，可在开始前使用 `bid.replace` 重新分配，或 `bid.release` 撤回承诺。 `GET /v1/restriction-desk?site=campus&day=0` 查询可调整的承诺与待核实方向。
- 用 `clock.advance` 推进演练时钟。调度可在承诺窗口起点使用 `dispatch.activate` 记录调用、用 `dispatch.stop` 记录尚未发生的缩短窗口、用 `bid.missed` 记录错过的窗口。 `GET /v1/site?id=campus` 看本站安排。
- 调度用 `GET /v1/checkpoint-preview` 按承诺和站预览交班。 `checkpoint.file` 固定事项，本站用 `checkpoint.ack` 核对实际接班，调度用 `checkpoint.close` 办结或明确转交。事项变化时原摘要不可继续确认。

## 计量与结算

全站使用离散的 15 分钟时段。演练时钟是从第 0 日起的整数分钟。一日 1440 分钟，窗口左闭右开。功率以 W 计，预算和履约量以 W·min 计。结算逐时段从 W·min 按合同分/kWh 换成整数分，余数向零取整。

- 计量使用 `baseline.set` 留存开始前的基线和事实依据。 `reading.record` 只登记已经结束的时段。重报以不同凭证说明缘由，作废用 `reading.reject`。 `GET /v1/evidence` 返回岗位可访问的历史版本。
- 先按 `GET /v1/meter-work?day=0` 查看未齐证据。全时段现场异常可用 `dispatch.excuse` 从履约扣收中排除。无法取得计量时，由计量岗提 `meter-missing.open` 并由调度在等待期结束后确认。`meter-missing.resolve` 决定可按缺证扣收或驳回；有效资料补入后按新依据进行补正。
- 用 `GET /v1/quote?dispatch=实际响应编号` 查询明细、暂缺项和预览指纹。 `statement.issue` 只能在等待期结束且证据处置齐全后签发，补正引用最新前单并出具增量。 `GET /v1/statement-proof?id=账单编号` 可重核当时使用的凭据。 `GET /v1/site-certificate` 只返回允许访问站点的明细。
- 按实际签发日用 `GET /v1/export?day=0` 核对分站净额。 `GET /v1/day-preview?day=0` 同时展示待交接承诺。财务用 `day.seal` 签发该日所见账据及待办。原日结可通过 `GET /v1/day-seal?day=0` 回读。次日的补正计入次日。 `GET /v1/control?day=0` 检查容量和结算凭据守恒。
