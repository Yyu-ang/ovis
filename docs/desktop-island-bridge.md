# Desktop Island Bridge

`packages/island` 是 Ovis 的独立本机接入服务。它复用 `sessions.list/read/events/prompt/answer` 与原始 `SessionSnapshot`，向 Connector 提供多主机快照、事件恢复、上下文、结构化回答与可选导航。它**不直接访问 Herdr，不重新识别 Agent**；`AgentStatus` 是 Ovis 本来就拥有的运行时状态。

协议版本：`desktop_island.v1`。类型以 `packages/protocol/desktop-island.ts` 为准。

## 启动与授权

```powershell
bun run packages/island/cli.ts --config <配置文件.json>
```

配置位于受当前用户保护的本机目录。默认目录为 `%APPDATA%\Ovis\desktop-island.json`。不存在、无效或没有真实 Ovis 主机配置时不会启动演示数据。生产连接器也不会用原型快照代替访问失败。

```json
{
  "version": 1,
  "mode": "read",
  "bind": "127.0.0.1",
  "port": 39779,
  "bearer": "replace-with-at-least-32-random-ascii-characters",
  "hosts": [{
    "id": "local-pc",
    "target_id": "local",
    "label": "This PC",
    "url": "http://127.0.0.1:7317",
    "token": "the-actual-ovis-token-the-user-intends-to-use"
  }]
}
```

- `mode: read` 只读；即使 Ovis 凭据可写，也禁止回答和导航。用户明确批准后才使用 `operate`。Bridge 自身 Bearer 与 Ovis 访问凭据分离。
- 最多 32 台主机，每台最多 500 个会话。`id` 是 Connector 看到的逻辑主机 ID，`target_id` 是 Ovis SDK 的实际机器 ID，两者可以不同。
- 仍可访问多个 Ovis 主机/账户环境；为每个环境配置 URL 与对应凭据。`token`、`deviceToken` 二选一，未配置的本地无密码安装按用户实际策略省略。
- 服务只绑定 IPv4 回环地址，Connector 必须有 `Authorization: Bearer <bearer>`。不开放 CORS，也不持有任意浏览器来源权限。
- Bearer 应来自操作系统随机数生成器，例如：`[Guid]::NewGuid().ToString("N") + [Guid]::NewGuid().ToString("N")`。非 Windows 配置文件必须仅所属用户可读；Windows 上请限制配置文件的 ACL 给实际使用它的账户。
- 明文 HTTP 仅接受 `127.0.0.1` 或 `[::1]`。其他 Ovis 主机必须使用 HTTPS 或受保护的本机通道，不把普通 `localhost` 名称解析当成安全证据。任何 Ovis 凭据都不打印到日志。

## API

| Method | Path | Data / actual result |
| --- | --- | --- |
| GET | `/api/island/v1/initialize` | 协议、epoch、游标、已启用的能力和上限 |
| GET | `/api/island/v1/snapshot` | 主机状态、会话与当前人工请求 |
| GET | `/api/island/v1/events?cursor=...&epoch=...&wait_ms=...` | 默认最长 25 秒的增量长轮询 |
| POST | `/api/island/v1/session/read` | `{session_id, prompts?}`，`prompts` 为 1–10 |
| POST | `/api/island/v1/prompt/answer` | 当前提示卡、实际目标、幂等 token、`PromptAnswer` |
| POST | `/api/island/v1/session/open` | 创建行时的 `host_id`、`pane_id` 和完整 `target` |

首次读取必须先取 `snapshot`。`resync_required` 表示游标无效、事件区间丢失或 epoch 不符，必须重新读快照。不是“忽略并继续 baseline”。每个进程有独立 epoch；即使会话/请求 ID 相同，也不能不同进程之间混合 append。

增量按会话、请求和主机聚合到净状态。最新的 `hosts[]` 保留全部近期变化的主机状态；旧 `host` 字段只兼容第一版读取器。没有新事件时，长轮询会保持等待直到自己的请求超时，不是错误。关闭服务会唤醒所有等待者并拒绝新的注册。

## 快照、时间与隐私

- 原始 `agent_status` 原样保留，`knownStatus` 仅作通用注意力分类。父子角色仅采信实际 pane 层次，不把会话名中的 Router/Reviewer 当作角色证据。
- 会话主机失联后标为 `offline`，并撤下其中的会话和有效人工请求；其操作不能继续使用旧缓存。其他主机仍可读取。后续恢复必须读新快照。
- `state_changed_at_ms` 使用 Ovis 实际报告的状态时刻。`progress_basis` 只表达这种证据是否存在，不把静默终端自动解释为无进展或异常。
- `started_at_ms` 与 `completed_at_ms` 的已经支持的路径是：同一会话目标的生命周期内，实际最新用户回合 `ts` 与对应助手最近一个 `end_ts`。这不能由会话创建时间、旧的页面加载时刻或刷新 tick 代替。
  - 开始时就在 `done` 的会话不会反推前一轮执行时长；没有连续观察或真实时间戳时为 `null`。
  - 目标绑定变化时不会继承上一目标的时间。不同代理与没有结构化对话的会话可能始终不提供真实执行时长，下游必须禁用对应派生事件并说明原因。
  - Ovis 自身有 `agent_progress` 时提供相关活动时间；它不表示所有后台 GPU 计算都持续报告进度。终端长时间无输出仍不能据此推断异常。
- `prompt` 保留当前 `InteractivePrompt` 的真实正文、类别、选项、多选、自填与可导航步骤。当前卡片读取失败，这一台主机的刷新失败，不把旧按钮当成仍然有效。
- `session/read` 最多取最近 10 轮，按实际 UTF-8 字节裁剪整段上下文与单轮工具输出。结果的 `truncated: true` 表示确有省略或对话恢复状态，不是装饰字段；完整响应包含少量自身元数据的预留预算。

## 回答和导航

- 只使用现有 `PromptAnswer` 通道；不会把 `sessions.send`  GK成结构化回答。提交前重新取当前卡片和会话目标，校验选项索引、自定义项、步骤互斥和实际能力。

- 幂等 token 在**首次异步读取前**占用。相同 token 和内容并发执行共享同一个 in-flight Promise；重复完成只回报同一个 receipt。大小写/字段顺序变化规范化才用于比较，不改变发给 Ovis 的实际内容。token 冒用于不同请求立即拒绝。内存接收去重最多 256 条，当前是防并发和本进程重试，不宣言跨进程完整幂等。
- `accepted` 是 Ovis 控制通道确认后的结果；`rejected` 是原路径拒绝；`operation_unknown` 是可能已送达但没有可确认结果。未知结果不得盲目重试，先让用户检查当前请求。
- 导航默认 `unsupported`。只有完成当前目标校验、并接入经过授权、能确认原窗口相应会话已激活的桌面适配器才会返回 `opened:true`。进程启动、URL 发出或点击事件发出均不自动等价于已导航成功。

## 读取错误

HTTP 对外返回稳定的错误码与说明，不镜像上游网络错误全文，避免把请求内容、访问凭据或本地路径泄露给客户端。`prompt_changed`、`stale_target` 是 409；`forbidden` 是 403；整体 Bridge 不可用为 503；上游超时为 504。切断 HTTP 客户端连接不会取消其它客户端共享的刷新。read/operate 与 localhost token 的全部作用都仅建立在用户的显式配置上。

## 验证

```powershell
bun test packages/island
bun x tsc -b packages/island/tsconfig.bun.json
bun test packages/protocol packages/sdk
```

现有模拟 SDK 覆盖多机快照隔离、净状态回放、超时关闭、实际回环握手、并发 token、UTF-8 字节预算、提示卡形状和真实运行时间证据。它不能替代真实 Agent 和两台实际 Ovis 的端到端测试，更不能代替桥接后岛仔安装、视觉和焦点验收。
