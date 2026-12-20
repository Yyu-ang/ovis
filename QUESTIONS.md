# QUESTIONS — codebuddy-blocked-flap

修 CodeBuddy 窗格被 herdr 误报 `blocked` 时留下的未决问题（实现见
`apps/host/agents/codebuddy/codebuddy-status.ts` 与 `apps/host/core/status.ts`）。

## 1. 真实 CodeBuddy 确认提示的措辞没有现场样本

验收标准 2（「构造一个真实的 CodeBuddy 确认提示，Ovis 必须报 blocked」）没有在活体窗格上做：
采样时 `w1S:p2` / `p3` / `p4` 三个 CodeBuddy 窗格都已是 `done`（标题变为 `✳ …`），且 `w1S:p4`
屏幕上还留着 CodeBuddy 的 429 限流错误（`429 usage exceeds frequency limit`），往里面输入
需要批准的 Bash 会动到 owner 正在用的窗格，也可能直接撞限流。所以目前「这是真提问」的判据
（`codebuddy-status.ts` 的 `ASKING`）是按 Claude-Code 风格对话框写的：

- `Do you want …`
- `❯ 1. Yes` / `> 1. …` 这种带光标编号的选项
- `1. Yes|No|Allow|Deny|Approve|Reject|Proceed|Cancel`
- `[y/n]` / `(yes/no)`
- `Enter to confirm`、`Esc to cancel`

如果 CodeBuddy 真正的权限对话框换了措辞（例如只写 `Allow Bash?` 而没有上述任何一行），在
5 秒 hold（`holdMs`）之后会退回 herdr 的 `blocked`，但在这 5 秒窗口内会显示成 `working`。
拿到一份真实确认提示的屏幕文本后，把它补进 `ASKING` 并加进
`codebuddy-status.test.ts` 的 `askingScreen` 即可。

## 2. herdr 0.9.5 的误判触发行只是推测

issue 猜它把 `└ Tip:` / `└ Auto review:` 这类 `└` 开头的行当成了提问。我们没有 herdr 源码，
无法证实；Ovis 侧现在对 herdr 的判定只做「blocked 且屏幕证明在跑 → working」这一条纠正，
不依赖这个推测成立。

## 3. 重连/首次基线路径还没有覆盖

采集器连上 herdr 时的首帧走 `status-collector.ts` 的 `onBaseline` / `onResync`，它们只用
`resting(...)`，没有过 `ownStatus.apply`（hermes 也是如此）。所以刚连上时一个真正在跑的
CodeBuddy 窗格会先按 herdr 的 `blocked` 显示一拍，随后由 poller 的 `onChange`
（`reportStatus`）或下一次 snapshot 纠正。如果要连这一拍也消掉，需要把 codebuddy 的纠正接进
`status-collector.ts` 的 `resting` 投影里。

## 4. 标题 spinner 只认盲文帧

活体观察：CodeBuddy 跑的时候标题是 `⠦ / ⠇ / ⠹ …`（盲文字符），跑完是 `✳ …`。所以标题
spinner 只认 U+2800–U+28FF；如果别的 CodeBuddy 版本在标题里用非盲文字符做 spinner，需要把
它加进 `TITLE_SPINNER`。屏幕状态行（`✸ Booting…` / `✺ Detecting…` / `✹ Waving…` /
`✸ Monitoring…`）和 `esc to interrupt` 是另外两个判据，不受影响。
