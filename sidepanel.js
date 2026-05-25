// Side panel — стриминговый чат, история, прерывание.

const messagesEl = document.getElementById("messages");
const form = document.getElementById("composer");
const input = document.getElementById("input");
const sendBtn = document.getElementById("send");
const stopBtn = document.getElementById("stop");
const banner = document.getElementById("banner");
const includePage = document.getElementById("include-page");
const historyPanel = document.getElementById("history-panel");
const historyList = document.getElementById("history-list");

// ===== State =====
let conversations = []; // [{id, title, zoConversationId, messages, createdAt, updatedAt}]
let activeId = null;
let port = null;
let busy = false;
let currentAssistantBubble = null; // DOM элемент текущего стримящегося ответа
let currentRoundText = ""; // текст текущего раунда

// ===== Storage =====
async function loadState() {
  const { conversations: c = [], activeConversationId } = await chrome.storage.local.get([
    "conversations",
    "activeConversationId",
  ]);
  conversations = c;
  activeId = activeConversationId || null;
  if (!activeId || !conversations.find((x) => x.id === activeId)) {
    if (conversations.length) activeId = conversations[0].id;
  }
  if (!conversations.length) {
    createNewConversation(false);
  }
}

async function saveState() {
  await chrome.storage.local.set({
    conversations,
    activeConversationId: activeId,
  });
}

function getActive() {
  return conversations.find((x) => x.id === activeId);
}

function createNewConversation(persist = true) {
  const conv = {
    id: crypto.randomUUID(),
    title: "Новый чат",
    zoConversationId: null,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  conversations.unshift(conv);
  // ограничим количество
  if (conversations.length > 50) conversations = conversations.slice(0, 50);
  activeId = conv.id;
  if (persist) saveState();
  return conv;
}

// ===== Banner =====
function showBanner(text, kind = "error") {
  banner.textContent = text;
  banner.className = `banner ${kind === "info" ? "info" : ""}`;
  banner.hidden = false;
}
function hideBanner() {
  banner.hidden = true;
}

// ===== Rendering =====
function render() {
  messagesEl.innerHTML = "";
  const conv = getActive();
  if (!conv || !conv.messages.length) {
    const div = document.createElement("div");
    div.className = "empty-state";
    div.innerHTML =
      "<strong>Привет 👋</strong>Спроси что-нибудь про текущую вкладку, или попроси кликнуть/заполнить что-то. Я отвечаю через твой Zo Computer.";
    messagesEl.appendChild(div);
    return;
  }
  for (const m of conv.messages) {
    renderMessage(m);
  }
  scrollToBottom();
}

function renderMessage(m) {
  if (m.role === "user") {
    const el = document.createElement("div");
    el.className = "msg user";
    el.textContent = m.content;
    messagesEl.appendChild(el);
  } else if (m.role === "assistant") {
    const el = document.createElement("div");
    el.className = "msg assistant";
    if (m.partial) el.classList.add("streaming");
    el.textContent = stripActionBlocks(m.content);
    messagesEl.appendChild(el);
    return el;
  } else if (m.role === "actions") {
    const el = document.createElement("div");
    el.className = "actions-block";
    for (const r of m.results) {
      const row = document.createElement("div");
      row.className = "action-row";
      const mark = document.createElement("span");
      mark.className = `action-mark ${r.ok ? "ok" : "fail"}`;
      mark.textContent = r.ok ? "✓" : "✗";
      const detail = document.createElement("span");
      detail.className = "action-detail";
      detail.textContent = describeAction(r.action);
      row.appendChild(mark);
      row.appendChild(detail);
      el.appendChild(row);
      if (!r.ok && r.error) {
        const errEl = document.createElement("div");
        errEl.className = "action-error";
        errEl.textContent = r.error;
        el.appendChild(errEl);
      }
    }
    messagesEl.appendChild(el);
  }
}

function describeAction(a) {
  if (!a) return "";
  if (a.type === "click") return `click → ${a.selector}`;
  if (a.type === "fill") return `fill → ${a.selector} = "${(a.value || "").slice(0, 60)}"`;
  if (a.type === "scroll") return `scroll ${a.direction || "down"} ${a.amount || ""}`.trim();
  if (a.type === "navigate") return `navigate → ${a.url}`;
  if (a.type === "wait") return `wait ${a.ms}ms`;
  if (a.type === "_invalid") return `[невалидный JSON]`;
  return JSON.stringify(a);
}

function stripActionBlocks(text) {
  return text.replace(/```action\s*\n[\s\S]*?```/g, "").trim();
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// ===== History panel =====
function renderHistory() {
  historyList.innerHTML = "";
  if (!conversations.length) {
    const li = document.createElement("li");
    li.className = "history-empty";
    li.textContent = "Пусто";
    historyList.appendChild(li);
    return;
  }
  for (const conv of conversations) {
    const li = document.createElement("li");
    li.className = "history-item" + (conv.id === activeId ? " active" : "");
    const t = document.createElement("div");
    t.className = "history-item-title";
    t.textContent = conv.title || "Без названия";
    const d = document.createElement("div");
    d.className = "history-item-date";
    d.textContent = new Date(conv.updatedAt).toLocaleString();
    li.appendChild(t);
    li.appendChild(d);
    li.addEventListener("click", () => {
      activeId = conv.id;
      saveState();
      render();
      renderHistory();
      historyPanel.hidden = true;
    });
    historyList.appendChild(li);
  }
}

// ===== Messaging =====
function ensurePort() {
  if (port) return port;
  port = chrome.runtime.connect({ name: "zo-chat" });
  port.onMessage.addListener(handlePortMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    if (busy) {
      finishStreamingBubble();
      setBusy(false);
    }
  });
  return port;
}

function handlePortMessage(msg) {
  if (!msg) return;
  const conv = getActive();
  if (!conv) return;

  if (msg.type === "round_start") {
    // создать новый assistant bubble
    currentRoundText = "";
    const m = { role: "assistant", content: "", partial: true };
    conv.messages.push(m);
    currentAssistantBubble = renderMessage(m);
    scrollToBottom();
  } else if (msg.type === "delta") {
    currentRoundText += msg.text;
    const m = conv.messages[conv.messages.length - 1];
    if (m && m.role === "assistant") {
      m.content = currentRoundText;
      if (currentAssistantBubble) {
        currentAssistantBubble.textContent = stripActionBlocks(currentRoundText);
        scrollToBottom();
      }
    }
  } else if (msg.type === "round_end") {
    const m = conv.messages[conv.messages.length - 1];
    if (m && m.role === "assistant") {
      m.content = msg.fullText;
      m.partial = false;
      if (currentAssistantBubble) {
        currentAssistantBubble.classList.remove("streaming");
        currentAssistantBubble.textContent = stripActionBlocks(msg.fullText);
      }
    }
    if (msg.conversationId) conv.zoConversationId = msg.conversationId;
    conv.updatedAt = Date.now();
    saveState();
  } else if (msg.type === "actions_executing") {
    const m = { role: "actions", results: msg.actions.map((a) => ({ action: a, ok: null })) };
    conv.messages.push(m);
    renderMessage(m);
    scrollToBottom();
  } else if (msg.type === "action_done") {
    const m = conv.messages[conv.messages.length - 1];
    if (m && m.role === "actions") {
      const idx = m.results.findIndex((r) => r.ok === null);
      if (idx >= 0) {
        m.results[idx] = { action: msg.action, ok: msg.ok, error: msg.error };
        // перерендерить
        const lastBlock = messagesEl.querySelector(".actions-block:last-of-type");
        if (lastBlock) {
          lastBlock.remove();
          renderMessage(m);
        }
        scrollToBottom();
      }
    }
  } else if (msg.type === "turn_done") {
    if (msg.conversationId) conv.zoConversationId = msg.conversationId;
    conv.updatedAt = Date.now();
    saveState();
    renderHistory();
    setBusy(false);
    finishStreamingBubble();
  } else if (msg.type === "aborted") {
    if (msg.conversationId) conv.zoConversationId = msg.conversationId;
    conv.updatedAt = Date.now();
    // помечаем последний ответ как прерванный
    const m = conv.messages[conv.messages.length - 1];
    if (m && m.role === "assistant" && m.partial) {
      m.partial = false;
      m.content = (m.content || "") + "\n\n[прервано]";
    }
    saveState();
    setBusy(false);
    finishStreamingBubble();
    render();
  } else if (msg.type === "error") {
    showBanner(msg.error || "Ошибка", "error");
    setBusy(false);
    finishStreamingBubble();
  }
}

function finishStreamingBubble() {
  if (currentAssistantBubble) {
    currentAssistantBubble.classList.remove("streaming");
    currentAssistantBubble = null;
  }
  currentRoundText = "";
}

function setBusy(state) {
  busy = state;
  sendBtn.hidden = state;
  stopBtn.hidden = !state;
  input.disabled = state;
}

// ===== Send =====
async function sendMessage(text) {
  if (!text.trim() || busy) return;
  hideBanner();
  const conv = getActive();
  if (!conv) return;

  conv.messages.push({ role: "user", content: text });
  if (conv.title === "Новый чат") {
    conv.title = text.slice(0, 50);
  }
  conv.updatedAt = Date.now();
  await saveState();
  render();
  renderHistory();

  setBusy(true);
  const p = ensurePort();
  p.postMessage({
    type: "start",
    payload: {
      text,
      includePage: includePage.checked,
      conversationId: conv.zoConversationId,
    },
  });
}

// ===== Event wiring =====
document.getElementById("open-options").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

document.getElementById("new-chat").addEventListener("click", () => {
  if (busy) port?.postMessage({ type: "abort" });
  createNewConversation();
  render();
  renderHistory();
  input.focus();
});

document.getElementById("toggle-history").addEventListener("click", () => {
  historyPanel.hidden = !historyPanel.hidden;
  if (!historyPanel.hidden) renderHistory();
});
document.getElementById("close-history").addEventListener("click", () => {
  historyPanel.hidden = true;
});

stopBtn.addEventListener("click", () => {
  port?.postMessage({ type: "abort" });
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = input.value;
  input.value = "";
  input.style.height = "auto";
  await sendMessage(text);
});

input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    form.requestSubmit();
  }
});

input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
});

// ===== Init =====
(async () => {
  await loadState();
  render();
  renderHistory();

  const { zoApiKey } = await chrome.storage.local.get(["zoApiKey"]);
  if (!zoApiKey) {
    showBanner("Нет API ключа. Открой настройки (⚙) и вставь zo_sk_... ключ.", "error");
  }
})();
