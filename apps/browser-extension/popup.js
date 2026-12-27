import { webAiProvider } from "../../packages/protocol/web-ai.ts";

const zh = chrome.i18n.getUILanguage().startsWith("zh");
const label = (en, cn) => zh ? cn : en;
const status = document.querySelector("#status");
const target = document.querySelector("#target");
const form = document.querySelector("form");
const button = document.querySelector("form button");
const end = document.querySelector("#end");
const code = document.querySelector("input");
if (zh) {
  document.documentElement.lang = "zh";
  document.querySelector("#warning").textContent = "允许本机 Ovis 共享此标签页的实时页面和聊天。已授权设备和代理可读取并操作页面，包括在你切换对话后。共享期间请勿输入凭据。";
  document.querySelector("label").firstChild.textContent = "来自你本机 Ovis Host 的一次性配对码";
  button.textContent = "连接此标签页";
  end.textContent = "停止共享";
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const site = webAiProvider(tab?.url);
  if (!site || tab.incognito) {
    status.textContent = label("Open a Muse or ChatGPT tab in a regular window first.", "请先在普通窗口中打开 Muse 或 ChatGPT 标签页。");
    return;
  }
  target.textContent = (site === "muse" ? "Muse" : "ChatGPT") + " · " + label("Window ", "窗口 ") + tab.windowId + " · " + label("Tab ", "标签 ") + tab.id;
  const send = action => chrome.runtime.sendMessage({ action, tabId: tab.id, windowId: tab.windowId, site, code: code.value.trim() });
  function show(connected) {
    form.hidden = connected;
    end.hidden = !connected;
    status.textContent = connected ? label("Sharing this tab only.", "仅共享当前标签页。") : "";
  }
  show(await send("state"));
  form.onsubmit = async event => {
    event.preventDefault();
    button.disabled = true;
    status.textContent = label("Connecting…", "连接中…");
    const connection = send("connect");
    code.value = "";
    const ok = await connection.catch(() => false);
    show(ok);
    if (!ok) status.textContent = label("Check this tab, close DevTools and request a new code.", "请检查当前页面，关闭开发者工具并重新获取配对码。");
    button.disabled = false;
  };
  end.onclick = async () => { await send("stop"); show(false); };
}
void init().catch(() => { status.textContent = label("Reopen the extension to retry.", "请重新打开扩展后重试。"); });
