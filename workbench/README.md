# Codex 多 Agent 工作台

用 `codex app-server` 的 JSON-RPC（JSONL over stdio）驱动 codex，把「事件 → 权限 → 执行 → 回传」做成可配置的工作流。

- 设计方案：`../design/codex-workbench-design.html`（浏览器打开）
- 工作流配置：`workflows/example.yaml`
- 协议类型：`src/appserver/generated/`（由 `npm run gen:types` 从本机 codex CLI 生成，是唯一事实来源）

## 已确认的决策

| 议题 | 决定 |
| --- | --- |
| 技术栈 | Node / TypeScript 全栈（Node 24 原生跑 .ts，零编译步骤） |
| 进程拓扑 | **每个仓库一个 app-server 进程**，按需启动、空闲回收 |
| 线程策略 | **默认持久可追溯**：同一会话复用同一 thread（`thread/resume`） |
| 交付范围 | **先只做工作台内复核**：收件箱 + 人工通过/驳回，外部回写暂不接 |

线程复用键是 `仓库 :: 角色 :: 档位:会话`：同会话同角色复用同一 thread；同仓库不同会话各自独立；档位参与键计算，已授权档位开出的 thread 不会被未知发送者复用。

> 界面语言：工作台 UI、CLI 输出与协议层文案均为英文；本 README 与设计方案文档仍是中文。
>
> 重启服务（Windows）：`Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*start-mock.ts*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`，然后 `npm run start:mock`。注意中文 Windows 的 `netstat` 状态列是「侦听」，按 `:8787` 过滤查不到监听进程，用上面的 CIM 方式更可靠。

## 跑起来

```bash
npm install          # 只依赖 yaml
npm test             # 34 个测试：策略、路由、触发器、事件源、交付、端到端、webhook 监听、失败路径、看板 API
npm run demo         # 用 mock app-server 跑三段场景，打印四段式轨迹
npm run start:mock   # 起工作台（mock 后端，看板在 /ui）—— PowerShell/cmd/bash 都能直接用
npm run start:real   # 起工作台（真实 codex 后端）
npm run check:codex  # 对真实 codex app-server 做握手/账号/模型/协议一致性自检
npm run gen:types    # 从本机 codex 重新生成协议 TypeScript 绑定
```

demo 覆盖三个场景：授权发送者（放行 + 审批通过）、未知发送者（只读 + 审批被拒 → turn 中断）、文档类任务（路由到 implementer）。最后打印完整 EVENT TRACE。

服务模式下投递一个事件：

```bash
curl -X POST http://127.0.0.1:8787/hooks/github.webhook \
  -H 'content-type: application/json' \
  -d '{"type":"issue_comment","sender":"github:team:platform","repo":"acme/payments",
       "title":"checkout 502","body":"@codex fix","labels":["bug"],
       "paths":["src/checkout.ts"],"conversationId":"issue-77","id":"issue-77"}'
```

IM 拉取源：事件源有两种 kind——`webhook`（被动收）与 `im`（主动拉）。IM 源按 `pollSeconds` 轮询，通过 `cli`（执行 `<command> pull [--conversation <id>] [--after <position>] --json` 并读 JSON）或 `http`（读同样形状的 JSON）取消息；拉到的消息转成 Trigger 后走同一套规则与流水线。

- **按会话逐个拉**：`channels` 现在是「要拉哪些会话」（Slack channel id、飞书 chat id…），每个会话单独拉一次，**各自维护游标**（`.workbench/positions.json`，键是 `源::会话`），重启不重放。`conversationParam` 决定会话 id 传参名（CLI 默认 `--conversation`，HTTP 默认 `conversation`）。
- **token 走环境变量**：HTTP 源用 `tokenEnv` 指定环境变量名，token 在拉取时才从环境读取，不进配置文件；`token` 内联值仍兼容但不推荐。
- `listen: mentions|all` 控制只收点名还是全收。

随包带了一个可跑的示例：`scripts/mock-im-cli.ts`（按会话维护位置；`MOCK_IM_LIVE=1` 可模拟持续有新消息）。

触发条件规则：每个事件源可以带一张**授权规则表**（dsh 的准入表思路），规则自上而下、第一条命中即决定：`条件 | 效果(accept/infer/ignore) | 规则名`。`accept` = 明确请求（授权档，可写可执行）、`infer` = 推断候选（只读探查，写操作要人工批）、`ignore` = 不受理。条件支持 `==` `!=` `contains` `not contains` `match/matches` `in` `not in`、`and/or/not`、括号；字段有 `sender` `source` `type` `repo` `title` `body` `text` `labels` `paths` `mentions_agent`（正文提到 @机器人）`is_bot`（机器人名单）`allowlist`（该源授权名单）。规则表可以在工作流 YAML 里声明，也可以在看板的 Source 页里改（改完立即生效，存到 `.workbench/sources.json`）。

事件源配置：工作流 YAML 里的 `trigger.sources` 只是**初始种子**，运行时的事件源注册表存在 `.workbench/sources.json`，可以在看板的「事件源配置」面板里增删启停，也可以走接口：`GET/POST /api/sources`、`PATCH/DELETE /api/sources/:id`。每条事件源可配 type、path、允许的事件类型、filter（`mention(@codex)` 或子串）、去重窗口（`24h` 这类）、启用状态。投递规则：未注册的路径返回 404；事件源停用、事件类型不在清单或没通过 filter，返回 202 `filtered` 并写明原因；通过才进编排。

看板界面：`npm run start:mock` 之后打开 http://127.0.0.1:8787/ui 。服务只监听 127.0.0.1：`WORKBENCH_TOKEN` 只用于 webhook 投递的校验，`/ui` 与 `/api/state` 是本机状态接口，不带令牌。

界面参考 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)，按工作流排成六个标签页：**Overview**（现在需要我做什么 · 系统状态 · 24 小时活动 · 执行器负载 · 一件活的工的时间线）、**Source**（事件源开关/收哪些/计数/丢弃原因，可新增编辑）、**Trigger**（事件流，按 24 小时新增/已被接受/被过滤筛选）、**Eval**（判定记录：结论、强度、命中规则、原因）、**Execution**（Ticket 列表与详情：授权 Mandate、分配 Assignment、交付与复核）、**Settings**（Eval 策略、执行与预算、交付通道、角色与步骤）。

Ticket 阶段互斥且先到先得：待复核 → 阻塞·失败 → 排队中 → 等待触发 → 进行中 → 已结束，由 `src/core/tickets.ts` 从一次运行推导（dsh 还有「待回答」一档，对应 agent 主动向人提问，我们目前只做复核，尚未提问）。Ticket id 由事件 id 派生，历史被裁剪也不会错位。界面轮询 `/api/state`（1.5 秒一次），可直接投递事件、在 Ticket 详情里点通过/驳回；服务没起时直接打开 `src/ui/dashboard.html` 会显示示例数据（离线模式）。

> Windows PowerShell 不支持 `VAR=value cmd` 这种 bash 写法，所以后端选择请走 npm 脚本：`npm run start:mock` / `npm run start:real`。真要设环境变量的话：PowerShell 用 `$env:WORKBENCH_BACKEND="mock"; npm start`，cmd 用 `set WORKBENCH_BACKEND=mock`，bash 才用前缀写法。

> 长期运行：在你自己的终端里 `npm run start:mock` 最省事（不会像会话内的后台任务那样到点被回收）。如果想让它在后台常驻，Windows 下可以这样拉起（PID 会写到 `.workbench/service.pid`，日志在 `.workbench/service.*.log`）：
>
> ```powershell
> cd G:\workspace\minimax\workbench
> Start-Process -FilePath node -ArgumentList scripts/start-mock.ts -WorkingDirectory (Get-Location) -WindowStyle Hidden `
>   -RedirectStandardOutput .workbench\service.out.log -RedirectStandardError .workbench\service.err.log
> ```界面沿用参考图的暗色四段式卡片（SOURCE → POLICY → EXECUTION → DELIVERY），下面挂四块：监听投递表单、角色与分配、任务看板、收件箱人工复核，底部是实时 EVENT TRACE。界面轮询 `/api/state`（1.5 秒一次），可直接投递事件、在收件箱里点通过/驳回；服务没起时直接打开 `src/ui/dashboard.html` 会显示示例数据（离线模式）。

工作台内复核（M1 交付范围）：

```bash
curl http://127.0.0.1:8787/inbox                       # 待人工复核的条目
curl -X POST http://127.0.0.1:8787/inbox/<id>/review \
  -H 'content-type: application/json' -d '{"decision":"approved","note":"ok"}'
```

监听端点：`POST /hooks/<source>`、`POST /events`、`GET /healthz`；支持 `WORKBENCH_TOKEN` 校验（`x-workbench-token` 头）与去重窗口。触发器是硬门槛：事件必须命中 `workflow.trigger.sources` 声明的来源与事件类型，并通过 `filter`（支持 `mention(@codex)` 与普通子串），否则只记录一条轨迹就结束，不会碰 codex。

## 真实 codex 联调现状（M1）

本机已装 `codex-cli 0.174.0`。`npm run check:codex` 对真实 app-server 的结果：

| 检查项 | 结果 |
| --- | --- |
| 进程启动 + `initialize` 握手 | 通过（userAgent `codex-workbench/0.174.0 (Windows 10.0.26300; x86_64)`，codexHome `~/.codex`） |
| `thread/start` + 策略回显 | 通过：回显 `approvalPolicy=on-request`、`sandbox=readOnly`，与发送值完全一致 |
| `account/read` | 可读：`requiresOpenaiAuth=true`（当前**未登录**） |
| `model/list` | 可读：`gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.1-terra`、`gpt-6.1-sol`、`gpt-6-astra`、`gpt-6-sol` |
| `turn/start` 真实推理 | **被环境阻塞**：模型流反复 `Reconnecting... N/5`（`responseStreamDisconnected` / `request timed out`） |

阻塞原因已定位在网络出口：本机访问 `api.openai.com` 与 `chatgpt.com` 均超时，`codex login` 也因此无法完成。要跑通真实推理，需要下面任一条件：

1. 给这台机器配能到 `api.openai.com` 的代理（`HTTPS_PROXY`），再执行 `codex login`；
2. 把工作台部署到能直连 OpenAI 的机器上跑；
3. 开发期继续用 `npm run demo` / `WORKBENCH_BACKEND=mock`。

即使在当前环境，工作台也不会挂死：codex 的 `error` 通知会被记录成轨迹，`budget.maxMinutes` 到点后 turn 标记为 `timeout`，产出照样进收件箱等人复核（这条路径已用真实 codex 端到端验证过）。

## 目录

```
src/appserver/   协议层：官方生成类型、JSONL 客户端、Mock app-server、每仓库进程池
src/sources/     Source 实现：IM 拉取（CLI / HTTP transport）与消息转换
src/core/        编排层：事件归一化、HTTP 监听器、策略判定、路由分发、线程注册表、审批中心、收件箱、交付、编排器
workflows/       工作流 YAML（example.yaml 为日常示例，smoke-real.yaml 为真实 codex 冒烟）
scripts/         demo、mock 入口、工作台服务、真实 codex 自检
test/            node:test 用例
```

## 还没做的

- **真实推理**：见上，网络出口 + 登录是硬阻塞
- **外部回写**：GitHub 评论等通道只保留配置形态（声明了会记为 skipped），未接凭据
- **并发与配额**：`concurrency`、`budget.maxTokens` 已解析但未强制；目前步骤串行执行，只有 `budget.maxTurns` 与 `budget.maxMinutes` 生效
- **人工审批**：服务模式按档位自动决策（`authorized` 放行，其余拒绝），没有接入交互式审批 Inbox；收件箱复核已是人工环节，但发生在执行之后
- **工作台 Web UI**：已有可用看板（四段式卡片 + 任务看板 + 收件箱复核 + 实时轨迹），但工作流画布、角色编排、监听配置仍是纯 YAML，没做成可视化编辑器
