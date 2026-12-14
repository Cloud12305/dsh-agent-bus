# dsh-agent-bus

**DeepSeek Harness 的跨会话消息总线。**
一个主控会话把任务分发给最多 N 个执行会话，执行完成的瞬间就能收到回报——不用定时轮询，不用在窗口之间复制粘贴。

```
        ┌──────────┐
        │   主控   │  派单 · 验收 · 合并
        └────┬─────┘
     ┌───────┼────────┐
     ▼       ▼        ▼
   执行A    执行B     执行C      各自独立上下文
     │       │        │
     └───────┴────────┘
        推送，不是轮询
```

> **状态：alpha（0.1.0）**，已在 Harness `0.2.1-rc.5` 上核对接口。
> 在存有凭据的机器上启用前，请先读[安全](#安全必读)。

### 验证状态

在真实 Harness 安装上实际核对过的：

| 集成点 | 状态 |
|---|---|
| 模块能加载；不再因 `deepseek-ai/*` 导入而激活失败 | **已验证**（真实 Host，2026-12-11） |
| `apply()` 执行、五个工具注册成功 | **已验证**（真实 Host） |
| 插件能拿到 `sessionController` | **已验证**——它在激活之后几秒才挂载，所以投递是每次调用时惰性解析的 |
| `prompt` 的请求体形状被接受 | **已验证**——用假会话 id 探测，返回的是 `session/not-found`，不是校验错误 |
| 会话 id 从哪个上下文字段解析 | **已验证**——`exec.agent.session.id`（第 3 个探针），`bus_diag` 会报告命中哪个 |
| 消息是否真的唤醒一个活会话 | **端到端已验证**——一个空闲会话收到注入、起了第 2 轮、反向调用 `bus_send`，主控收到了回复 |

端到端那一跑，在目标会话的日志里留下了这条链：

```
turn/end            第 1 轮结束，会话空闲
agent/inbox/spliced 总线消息写入 next-turn
turn/start          第 2 轮          ← 被唤醒
user/message        "[bus] main → ..."
assistant/message   bus_send({ to: "main", text: "PONG-BUS-OK" })
turn/end            第 2 轮结束
```

---

## 解决什么问题

Harness 的子代理属于某一个会话：结果回流给启动它的父会话，成本也记在父会话的上下文里。
当每条工作分支大到"值得拥有自己的历史、自己的压缩、自己的模型"时，子代理就不合适了。

开几个独立顶层会话能解决上下文问题，但会制造消息问题：它们彼此说不上话。
常见替代方案是共享目录加定时器，每隔几分钟唤醒一次——能用，但延迟以分钟计，且每次唤醒都烧一轮 token。

本插件用 Harness 自己的会话控制器补上这一段：一个把消息放进目标会话收件箱并立即起一轮的操作。

## 工作原理

投递调用会话控制器的 `prompt`：

```js
prompt(
  {
    requestId,                     // 幂等键
    sessionId,
    mode: 'queue' | 'steer',       // queue = 下一轮；steer = 打断当前轮
    content: [{ type: 'text', text }],
  },
  signal,                          // 必须是真 AbortSignal：控制器会调 throwIfAborted()
)
```

* `queue` 追加到目标收件箱，目标空闲时立即起一轮。
* `steer` 在下一个步骤边界打断正在运行的轮次。
* `requestId` 让重试变成空操作，而不是重复投递。

插件在这个原语之上加了注册表、限流、消息大小上限，以及固定的"来自 AI"标记。

**自动转发。** 已加入的 worker 一轮结束时，插件**自己**把它最后的输出转给主控，
不再依赖 worker 记得调 `bus_send`——那是纯模型驱动汇报最大的可靠性缺口。
`bus_diag().observed` 会统计会话事件数、轮次结束数、已转发数与跳过数，
接线失效会表现为一个数字，而不是一片沉默。

## 依赖

* Harness 提供 `sessionController.prompt`。它由 **web/桌面** bundle 挂载；`headless` profile 没有，
  所以插件在 headless 里能加载但无法投递。跑一次 `bus_diag` 即可确认。
* **只支持顶层会话**。会话控制器把子代理持有的会话挡在 `prompt` 之外：子代理可以 `bus_join`，
  但投递给它会失败并报 `subagent-not-addressable`。每个执行会话请单独开一个对话。
* Node.js 22+（ESM，测试用 `node:test`）。
* 一个你能编辑 `cordis.patch.yml` 的 profile。

## 安装

本包是 **bundle**：`package.json` 声明 `dsh.bundle.patch`，`cordis.patch.yml` 插入一行 Host 插件。

**用插件管理器**：以本目录绝对路径作为目标执行 `install_bundle`，插件行 `agent-bus` 会出现在 profile 中并在重启后保留。

**手工方式**：向 profile 的 `cordis.patch.yml` 追加：

```yaml
- insert:
    - id: agent-bus
      name: dsh-agent-bus
      config:
        maxWorkers: 3
```

并让该 profile 的 `node_modules` 能解析到本包。

> 由桌面应用托管的 profile 不能用 `dsh` CLI 编辑
> （会报 `profile "desktop" is managed exclusively by the Electron application`）。
> 请走插件管理器，或另建一个 profile 做开发。

## 配置

全部可选。

| 字段 | 默认 | 含义 |
|---|---|---|
| `prefix` | `[bus]` | 每条转发消息头部的标记。 |
| `maxWorkers` | `3` | 允许加入的执行会话数；主控不占名额。范围 1–32。 |
| `allowWorkerToWorker` | `false` | 为 false 时，执行会话只能对主控说话。 |
| `rateLimitPerMinute` | `20` | 每分钟全局发送预算；`0` 关闭限流。 |
| `maxMessageBytes` | `16384` | 单条消息字节上限（UTF-8）。 |
| `annotate` | `true` | 追加一行固定提示，标明消息来自 AI 而非人类。 |
| `autoForward` | `true` | worker 一轮结束时，自动把它的最终回答转给主控。 |
| `forwardMaxChars` | `4000` | 自动转发的字符上限，超长截断。 |
| `forwardCooldownMs` | `2000` | 同一 worker 两次自动转发的最小间隔。 |
| `allowSpawn` | `true` | 允许主控用 `bus_spawn` 自己开执行会话。 |
| `maxSpawned` | `3` | 一次运行中，插件最多能创建几个会话。 |
| `coalesceWindowMs` | `0` | 同一 worker 的连续发送在这个窗口内合并成一条。`0` 表示不合并。 |
| `dryRun` | `false` | 不真正投递，只返回预览。用来安全地验证接线。 |

配置非法时在激活阶段一次性报出全部问题，而不是等到第一条消息才失败。

## 工具

| 工具 | 作用 |
|---|---|
| `bus_join(role, label?)` | 以 `hub` 或 `worker` 身份加入，每个会话调用一次。 |
| `bus_leave(target?)` | 退出，或移除其他成员。主控可移除任何人，worker 只能移除自己。会释放名额。 |
| `bus_spawn(label, cwd?, workspaceId?, preset?)` | 在主控所在的工作区里新建一个顶层会话，并引导它以 worker 身份加入总线。 |
| `bus_send(to, text, mode?, priority?)` | 按 id 或标签投递给已加入的会话；`priority: "urgent"` 等同于 steer。返回"已受理"，不等待回复。 |
| `bus_recall(to)` | 撤回还在该会话队列里的总线消息；绝不会删掉你手打的消息。 |
| `bus_roster()` | 列出已加入会话的角色、标签与名额占用。 |
| `bus_diag()` | 报告 prompt 接口是否可用、会话 id 从哪个上下文字段解析到。 |

## 快速开始

1. **主控**：`bus_join(role: "hub", label: "main")`
2. **各执行会话**：`bus_join(role: "worker", label: "frontend")`
3. **派单**：主控执行 `bus_send(to: "frontend", text: "<派活单>")`
4. **干活**：执行会话自动起一轮，干完调用 `bus_send(to: "main", text: "<八行回报>")`
5. **验收**：主控自动起一轮，收件箱里就是那份回报。

建议先用 `dryRun: true` 走一遍，确认每一步返回的预览符合预期，再关掉。

## 安全（必读）

**转发进去的消息，在目标会话里就是"用户说的话"。**
Harness 的消息来源枚举是 `user | model | tool | system-prompt | model-selection |
runtime-context | working-directory | user-approval | ptc-mode | tool-registry | user-rpc`，
**没有 `agent` 这一项**。所以接收方在协议层无法区分"另一个 AI 说的"和"你打的"。

这既是真能力，也是真风险：一个把主控消息当人类指令的执行会话，可能被引导去做你没批准的事；
两个会话互相转发还能无限烧 token。

本插件自带的缓解：

* 固定 `[bus]` 前缀 + 一行警示（`annotate`）；
* 星型拓扑，执行之间默认禁止互发；
* 消息大小上限与全局限流；
* 显式注册表，只有已加入的会话可寻址；
* `dryRun` 用于在不投递的前提下验证接线。

必须你自己做的：

* 除深思熟虑外，保持 `allowWorkerToWorker: false`；
* 破坏性操作交给权限策略把关——**总线消息永远不构成批准**；
* 给这些 AI 的机器与凭据，就当是直接给它们本人；
* `maxWorkers` 保持小；协调成本增长快于吞吐。

如果你的 Harness 版本将来支持 `agent` 来源，优先用它替代文本标记。

## 已知限制

* **注册表在内存里**：Host 重启后清空，各会话需重新 `bus_join`。没有持久化，没有跨重启队列。
* **只支持顶层会话**：被委派的子代理可以加入名单，但永远不能作为投递目标——会话控制器会拒绝。
  这是平台边界，不是缺功能。
* **会话 id 是尽力解析**：执行上下文在不同构建里字段名不统一，`lib/session-id.js` 按顺序探测，`bus_diag` 会告诉你命中的是哪一个。
* **没有投递回执**：`bus_send` 只表示"已受理"，不代表对方读过或照做。
* **没有界面**：本版是纯 Host 插件，查看名单靠工具调用。
* **Alpha**：1.0 之前工具名与配置字段可能变化。

## 路线图

* 执行会话轮次结束自动转发摘要给主控（事件驱动，不占模型调用）；
* 侧栏面板：名额、状态、每个执行会话最近一次回报；
* 通过收件箱投影做投递回执；
* 注册表跨重启持久化；
* 按会话对的限流与消息深度计数，让环路不可能成立。

## 开发

```sh
node --test        # 17 个测试，不需要 Harness
```

覆盖：配置校验、名额核算、投递体形状（前缀、警示、requestId、mode）、
执行互发拒绝、限流、大小上限、`dryRun`、接口缺失时的失败路径，
外加一个集成测试：导入 `index.js`、套在假 Host 上、跑通 join → send。

**本包不得 import 任何 `deepseek-ai/*`。**
装进 profile 的插件，模块解析从自身目录开始而不是 Harness 安装目录，
裸导入会在激活阶段报 `ERR_MODULE_NOT_FOUND`。
正确做法：用普通对象 + 原生 JSON Schema 注册工具，通过 `ctx.get(name)` 取 Host 服务，
这样即使某个 profile 没有该服务，插件仍能加载。

```
index.js            apply(ctx, config)：注册五个工具
lib/config.js       默认值与校验
lib/bus.js          注册表、限流、投递
lib/session-id.js   执行上下文探测
cordis.patch.yml    bundle 行
locale/{en,zh}.json 插件管理器里的标题与描述
```

## 许可

MIT，见 [LICENSE](./LICENSE)。
