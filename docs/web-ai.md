# Web AI 会话（issue #38）

Ovis 通过 Herdr 管理终端 AI。本文档记录 Web AI 会话（首个验证对象 `https://chatgpt.com/`）的设计、复用结论和尚未支持项。需求、核心需求、技术调研要求与 P0 验收标准见 issue #38。

## 需求（issue #38 的节选）

- 新增 Web AI 会话类型，与现有终端会话并列。首个验证对象为 `https://chatgpt.com/`，追加 Web AI 会话，直接加载官方网页，保留原始界面及正常登录方式，而非重新调用模型 API。
- 同一会话支持原始浏览器视图和 Ovis 原生简洁聊天视图，可随时切换；两者共享实际会话、上下文、消息及生成状态，切换不重复提交任务，不打断生成。
- 终端 Agent 可通过明确的程序化接口启动 Web AI、创建或选择会话、发送任务、查询状态、读取结果及中断生成，实现任务级双向通信，而非依赖人工逐步点击。
- 支持用户人工接管，并研究多会话独立运行及现有跨设备架构的兼容性。

## 设计结论

第一版（本 PR 实现的部分）复用现有架构，不引入新的渲染技术栈：

- 一个 Web AI 会话就是浏览器面板（packages/protocol/browser-panel.ts，apps/host/services/browser/browser-panels.ts）的面板，其 url 在 Web AI 站点 `https://chatgpt.com/` 上（首页或站内任意路径）。打开它就是 `POST /api/browser-panels`，body 里 `{ pane_id, url: "https://chatgpt.com/" }`。
- 会话层（packages/protocol/web-ai.ts）：`WebAiSession { id, url, views }`，`id` 是面板 id（会话与面板是一体），`url` 记录面板当前所在页面地址；`webAiSessions(panels)` 从面板列表取出会话。`isWebAiUrl` 按站点 origin 判断（`new URL(url).origin === "https://chatgpt.com"`），因此 `https://chatgpt.com/`、`https://chatgpt.com/c/...` 等合法对话路径都算 Web AI 页面，而 `https://chatgpt.com.evil.com/` 不算。
- 会话身份与当前导航地址解耦：`sameWebAiSession` 只比较面板 id，不比较 url。同一站点上两个面板（如 `https://chatgpt.com/` 与 `https://chatgpt.com/c/abc`）是两个独立会话，不会被去重合并；一个会话内导航到不同对话路径也不改变会话身份。
- 两个视图：`web` 是面板显示的原始页面；`chat` 是 Ovis 原生简洁聊天视图，同一真实会话（同一面板）。视图切换只改变当前绘制的视图，不向页面发送任何内容，因此不重复提交任务、不打断生成。
- 终端 Agent 接口复用浏览器控制（packages/protocol/browser-control.ts）：开始 = 打开面板或 start control；选择 = 面板 id；发送任务 = start control 后 `act` 的 `navigate`（到会话地址）、`type`（任务文本）、`press`（Enter）；查询状态与读取结果 = `read` / 控制状态（`GET <panel>/control?after=<seq>`）；中断生成 = 点击页面自己的停止控件（`click`）或 `press` Escape。这些动作都是已有的 `AgentAction`，任务级双向通信由此建立。

## 复用与架构评估

评估了现有 Ovis 架构与 WebView/浏览器桥接能力：

- apps/desktop 是 Electron，只有 `openExternal`；没有 BrowserView/WebView。apps/mobile 的 Capacitor WebView 只在本机页面。因此本 PR 不引入 WebView/桥接，也不预设具体技术栈。
- 复用而非复制：浏览器面板负责"哪个 tab 持有哪个页面"（生命周期、跨设备、agent 控制）；浏览器控制负责"agent 如何操作一个页面"（navigate/type/press/click/read/scroll/screenshot，带 key、持有与人接管的规则）。Web AI 会话只是面板的一个 url，所以复用两者，并新增会话层把它命名为 Web AI 会话。
- 原始界面与正常登录：Web AI 面板是站（非本机 localhost），按现有规则由该 PC 上安装的 agent 浏览器（Chrome/Chromium/Edge/Brave）以其自身配置打开，复用该浏览器的登录；人可以在面板上接管（person hold）。没有绕过认证或访问限制，也没有调用模型 API。
- 执行 Host 与网络出口：外部网站面板只在该 PC 上打开，由该 PC 的 agent 浏览器发出网络请求；面板记录里的 `machine_id` 说明是哪台 PC（`local` 是本机）。SSH 远程主机上的外部网站面板会被 `browser_wrong_pc` 拒绝，因此目前不宣称支持任意远程主机执行 Web AI 会话（见 P1/P2 后续优化）。

## DOM 结构化消息提取（调研结论）

- 尚未实现。调研要点：ChatGPT 官方网页的 DOM 结构会随其自身更新而变化，本仓库没有现成的选择器；本 PR 不预设具体选择器。
- 现状可用 agent control 的 `read`/`act`（read 返回页面文本与可点击元素），足以观察消息；把观察到的内容整理成结构化消息（user/assistant、流式状态）需要实测一次真实页面的选择器（data-testid 等），在实测后确定。
- 备选：通过 CDP 的 DOM 快照（control 的 cdp 地址），但同样需要选择器。

## 流式状态监听

- 面板与控制已有状态推送：面板变化经 `browser-panels` 机器事件；控制经控制状态（`seq` 增量，`GET <panel>/control?after=<seq>`）。页面内流式属于页面自己；简洁聊天视图如需跟随，应在读取页面 DOM 时看到最新内容。

## 可行性验证项

- 正常登录：复用 agent 浏览器自身配置；人可接管。
- 后台执行：控制在面板/控制生命周期内独立，任务可在后台继续。
- 会话隔离：每个面板（会话）独立；配置隔离（agent profile，每个 PC 一个）。
- 权限边界：复用既有 BROWSER_REFUSALS（如 `browser_control_unavailable`、`browser_control_held`、`browser_control_person_only` 等）。

## 审计意见对照（PR #61 第一轮）

审计要求“需整改后重新审计，暂不合并”，已对照整改本 PR 能处理的部分：

- 已从 PR 描述移除 `Resolves #38`（避免提前关闭需求），保留 #38 为未完成。
- URL 匹配改为站点 origin：`isWebAiUrl` 接受 `https://chatgpt.com/` 及站内路径（如 `/c/<id>`），拒绝 `https://chatgpt.com.evil.com/`；会话 `url` 记录实际页面地址；`sameWebAiSession` 只按面板 id 比较，身份与导航地址解耦；测试覆盖“同一站点两个面板是两个会话、不会被去重合并”。
- 文档补充执行 Host 与网络出口说明：外部网站面板只在该 PC 上打开（`machine_id`），SSH 远程主机的外部网站面板会被 `browser_wrong_pc` 拒绝，不宣称支持任意远程主机执行。
- 本 PR 已基于最新 beta 重排：base 为 origin/beta 最新提交 `994ad53d5433`，无冲突合并；分支不再包含 `.github/workflows/build-apk.yml`（该文件不在 beta 上，与本 PR 的 Web AI 范围无关）。
- 审计中其余 P0 项属于后续实现/验证工作，本 PR 暂不宣称完成：Herdr 回归测试、可见的 Web AI 新建会话入口与真实打开/登录/发送/查看验证、执行 Host 与浏览器类型/网络出口诊断界面、可安装 APK 与 Host 版本/构建日志/SHA-256/截图录屏、原生聊天视图与结构化消息提取、流式增量同步、任务级接口与端到端闭环。

## 尚未支持（明确记录）

- 复杂工具卡片、附件、并行能力等官方网页能力不支持；简洁聊天视图只提取消息文本。

## 相关文件

- packages/protocol/web-ai.ts — Web AI 地址、视图、会话类型与从面板列表取出会话
- packages/protocol/web-ai.test.ts — 这些纯逻辑的测试
- 复用：packages/protocol/browser-panel.ts、packages/protocol/browser-control.ts、apps/host/services/browser/browser-panels.ts、apps/host/services/browser/browser-control.ts
