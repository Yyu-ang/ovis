# Web AI 会话实施交接单（issue #38）

本文档是 PR #61（feat/web-ai-session）的实施交接单：给执行者一个按顺序可落地的计划，覆盖 #38 全部核心需求。审计结论为“暂不合并、不关闭 #38”，最终交付必须同时具备：用户可操作界面、双视图、自动化通信、诊断信息、可体验安装产物。

PR：https://github.com/Yyu-ang/ovis/pull/61
Issue：https://github.com/Yyu-ang/ovis/issues/38
当前 base：origin/beta（994ad53d5433），分支：feat/web-ai-session。

## 0. 已交付（可复用，不要再重复做）

- `packages/protocol/web-ai.ts` / `web-ai.test.ts`：`WEB_AI_URL`、`WEB_AI_ORIGIN`、`WEB_AI_VIEWS`、`WebAiSession { id, url, views }`、`isWebAiUrl`（origin 匹配，接受站内任意路径，拒绝仿冒域）、`webAiSessionOfPanel`、`webAiSessions(panels)`、`sameWebAiSession`（按 id）、`parseWebAiSession`。已通过 typecheck 与 13 个测试。
- `docs/web-ai.md`：需求节选、设计结论、复用结论、DOM 提取调研、执行 Host / 网络出口说明、审计对照。
- PR 已移除 `Resolves #38`；分支不再含 `.github/workflows/build-apk.yml`。

## 1. 入口位置与复用组件

- 入口：CommandPalette（`apps/web/src/components/CommandPalette.tsx`）或面板头部新建动作，新增 "Web AI 会话（ChatGPT）" 项。
- 打开面板：`POST /api/browser-panels`，body `{ pane_id, url: "https://chatgpt.com/" }`（复用 `apps/host/routes/browser-routes.ts`、`apps/host/services/browser/browser-panels.ts`）。
- 识别：`packages/protocol/web-ai.ts` 的 `webAiSessions(panels)` / `isWebAiUrl`。
- 不新增渲染技术栈：复用 Browser Panel（`packages/protocol/browser-panel.ts`）与 Browser Control（`packages/protocol/browser-control.ts`、`apps/host/services/browser/browser-control.ts`）；人输入复用既有 person input / hand-back 路径。

## 2. 登录与会话生命周期

- 执行 Host 上唯一的 agent 浏览器（Chrome/Chromium/Edge/Brave，`profile: "agent"`）承载 ChatGPT 会话；profile 持久，一次手动登录后，后续控制、面板切换、Host 重启后登录保持。
- 若 Headless 环境无法完成登录：通过面板的 site notice / person takeover 输入在 agent 浏览器 profile 中完成一次手动登录；不绕过认证或访问限制。Headless 登录限制需在交付说明中明确。
- 会话生命周期：面板与会话是一体（id = panel id），随面板归属（owner/tab）变化；控制随控制生命周期独立。

## 3. 双视图同步方案

- `views = ["web", "chat"]`（`packages/protocol/web-ai.ts`）。
- `web`：面板以原始页面帧展示（由 agent 浏览器按控制状态绘制）。
- `chat`：Ovis 原生简洁聊天视图，从同一真实会话的 DOM（复用 browser read）提取消息文本与生成状态。
- 两者共享同一面板 id（会话一体）、同一 URL / 页面；视图切换只改变展示方式，不导航、不重复发送、不打断生成，上下文与消息保持。

## 4. 任务级自动化接口（复用 Browser Control 之上，非仅原语）

终端 Agent 通过明确任务级接口（复用现有 host 路由与 SDK surface，不以 navigate/type/press/read/click 原语或文档代替）：

- `open` / `select`：创建/选择 Web AI 会话（复用 `browser.open` / `browser.list` + `webAiSessions`）。
- `send`：在会话页面上把任务发送到 ChatGPT composer（task 级封装为 type + submit）。
- `state`：查询生成状态（复用 controlState 与页面 DOM 状态）。
- `wait`：等待任务完成（轮询，带超时）。
- `read`：读取完整结构化回答（从会话 DOM 提取结构化消息）。
- `interrupt`：中断/结束任务。
- `takeOver`：人工接管（person input / hand-back）。

端到端验证：提供一个脚本/测试，在真实 Chrome 上创建会话、通过任务接口发送任务、自动获取结构化结果，并录屏。

## 5. 诊断

- 每个 Web AI 会话面板显示：执行 Host（`machine_id` / pc）、浏览器类型与路径（`findChrome`）、网络出口（代理环境变量 / 直连）、以及浏览器缺失（`browser_control_unavailable`）与连接失败时可理解的反馈。
- 多会话验证：两个面板（首页与 `/c/abc`）不因同 URL 被去重合并（已有测试覆盖）。

## 6. 交付方式与阻塞项

- 独立测试部署/安装产物：匹配 Host 与客户端的版本，附提交 SHA、安装步骤、构建日志、校验值（SHA-256）、真实操作录屏。
- APK：如移动端需要，提供 APK；否则明确不提供。
- 阻塞项：需要一台有 Chrome/Chromium 的 Windows 测试 PC（或 CI 浏览器）、ChatGPT 登录（提供手动登录方案）、Herdr 回归测试（需依赖齐全环境中运行）。

## 7. 建议执行顺序

1. 可见 Web AI 新建入口 + 打开 ChatGPT 面板（UI + host）。
2. 诊断 UI（执行 Host / 浏览器类型 / 网络出口）。
3. 任务级接口（SDK surface + host 路由 + 端到端测试/录屏）。
4. 双视图（web + chat）与结构化提取/流式同步。
5. 可体验安装产物与 Herdr 回归测试。

全部验收通过前不批准合并、不关闭 #38。
