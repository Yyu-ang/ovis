const zh = chrome.i18n.getUILanguage().startsWith("zh");
const label = (en, cn) => zh ? cn : en;
const status = document.querySelector("#status");
const hostsBox = document.querySelector("#hosts");
const form = document.querySelector("form");
const button = document.querySelector("#pair");
const end = document.querySelector("#end");
const code = document.querySelector("input");
if (zh) {
  document.documentElement.lang = "zh";
  document.querySelector("#intro").textContent = "将此浏览器与你的 Ovis Host 配对一次。之后 Ovis 会列出此浏览器的 Muse 与 ChatGPT 标签页，由你选择打开哪个——不用每个标签页都输配对码。";
  document.querySelector("#warning").textContent = "配对后，该 Host 可看到你的 Muse 与 ChatGPT 标签页的标题和地址，且仅在你于 Ovis 中选择某个标签页时才共享它。Host 可在本机或同一专网的另一台电脑上。共享期间请勿输入凭据。";
  document.querySelector("#code-label").textContent = "来自你 Ovis Host 的一次性配对码（可跨机粘贴）";
  button.textContent = "配对此浏览器";
  end.textContent = "停止共享此标签页";
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const send = action => chrome.runtime.sendMessage(action);
  async function show() {
    const state = await send({ action: "state" });
    hostsBox.replaceChildren();
    for (const host of state?.hosts ?? []) {
      const row = document.createElement("div");
      row.className = "host";
      const name = document.createElement("span");
      name.textContent = label("Paired with ", "已配对：") + host.hostName
        + (host.connected ? label(" · connected", " · 已连接") : label(" · not connected", " · 未连接"));
      const forget = document.createElement("button");
      forget.className = "secondary";
      forget.textContent = label("Forget this Host", "忘记此 Host");
      forget.onclick = async () => { await send({ action: "forget", hostId: host.hostId }); await show(); };
      row.append(name, forget);
      hostsBox.append(row);
    }    const sharing = !!tab && (state?.sharedTabIds ?? []).includes(tab.id);
    end.hidden = !sharing;
    if (sharing) status.textContent = label("Sharing this tab. Pick other tabs in Ovis.", "正在共享此标签页。其他标签页在 Ovis 中选择。");
    else if ((state?.hosts ?? []).length) {
      status.textContent = label("Paired. Pick a tab to open in Ovis.", "已配对。在 Ovis 中选择要打开的标签页。");
    }
  }
  await show();
  form.onsubmit = async event => {
    event.preventDefault();
    button.disabled = true;
    status.textContent = label("Pairing…", "配对中…");
    const pairing = send({ action: "pair", code: code.value.trim() });
    code.value = "";
    const ok = await pairing.catch(() => false);
    if (ok) await show();
    else status.textContent = label(
      "Could not reach that Host. Check that both computers are on the same private network, and request a new code.",
      "无法连接该 Host。请检查两台电脑是否在同一专网，并重新获取配对码。");
    button.disabled = false;
  };
  end.onclick = async () => { await send({ action: "stop", tabId: tab?.id }); await show(); };
}
void init().catch(() => {
  status.textContent = label("Reopen the extension to retry.", "请重新打开扩展后重试。");
});