// Background service worker — стриминговый чат с Zo API, многораундовое выполнение действий,
// поддержка прерывания.

const ZO_API_URL = "https://api.zo.computer/zo/ask";
const DEFAULT_MODEL = "anthropic:claude-opus-4-7";
const MAX_PAGE_TEXT = 12000;
const MAX_ACTION_ROUNDS = 6;

// ===== Popup-окно вместо side panel (работает в любом Chromium-браузере) =====
let panelWindowId = null;

async function openOrFocusPanel() {
  if (panelWindowId !== null) {
    try {
      const win = await chrome.windows.get(panelWindowId);
      if (win) {
        await chrome.windows.update(panelWindowId, { focused: true });
        return;
      }
    } catch (_) {
      panelWindowId = null;
    }
  }
  const display = await getPrimaryDisplaySize();
  const width = 420;
  const height = Math.min(900, display.height - 80);
  const left = Math.max(0, display.width - width - 20);
  const top = 40;
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL("sidepanel.html"),
    type: "popup",
    width,
    height,
    left,
    top,
    focused: true,
  });
  panelWindowId = win?.id ?? null;
}

async function getPrimaryDisplaySize() {
  // Без displays permission используем экран текущего окна
  try {
    const current = await chrome.windows.getCurrent();
    return {
      width: current.width ?? 1280,
      height: current.height ?? 800,
    };
  } catch {
    return { width: 1280, height: 800 };
  }
}

chrome.action.onClicked.addListener(() => {
  openOrFocusPanel().catch((err) => console.error("[zo] open panel failed:", err));
});

chrome.windows.onRemoved.addListener((id) => {
  if (id === panelWindowId) panelWindowId = null;
});

chrome.runtime.onInstalled.addListener(() => {
  console.log("[zo] installed");
});

// ===== System prompt =====
const SYSTEM_PROMPT = `Ты ассистент внутри расширения Chrome. Пользователь видит твои ответы в боковой панели браузера.

Ты можешь либо просто отвечать текстом, либо выполнять действия на текущей странице. Чтобы выполнить действия, вставь в ответ один или несколько блоков:

\`\`\`action
{"type": "click", "selector": "button.submit"}
\`\`\`

Доступные типы действий:
- {"type":"click","selector":"CSS-селектор"} — кликнуть по элементу
- {"type":"fill","selector":"CSS-селектор","value":"текст"} — вписать значение в input/textarea/contenteditable
- {"type":"scroll","direction":"up|down|top|bottom","amount":500} — скроллить страницу
- {"type":"navigate","url":"https://..."} — перейти на URL в текущей вкладке
- {"type":"wait","ms":1500} — подождать миллисекунд

Правила:
1. Если задачу можно решить ответом — просто отвечай, без блоков action.
2. Перед действиями кратко объясни план в одну-две строки.
3. Используй устойчивые CSS-селекторы: id, data-*, aria-*, текст через :has() если возможно.
4. После каждого раунда действий ты получишь свежий снимок страницы и сможешь продолжить.
5. Когда задача выполнена — отвечай текстом без блоков action, это сигнал «готово».
6. На русском, кратко.`;

// ===== Page context capture =====
async function getActiveTabContext() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) return null;

  // chrome:// и подобные нельзя скриптить
  if (!/^https?:|^file:/.test(tab.url || "")) {
    return { url: tab.url || "", title: tab.title || "", text: "", blocked: true };
  }

  try {
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const clone = document.body ? document.body.cloneNode(true) : null;
        if (clone) {
          clone.querySelectorAll("script,style,noscript,svg,iframe").forEach((n) => n.remove());
        }
        const text = (clone?.innerText || "").replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
        return {
          url: location.href,
          title: document.title,
          text,
        };
      },
    });
    if (!result) return { url: tab.url, title: tab.title, text: "", blocked: false };
    const trimmed =
      result.text.length > MAX_PAGE_TEXT
        ? result.text.slice(0, MAX_PAGE_TEXT) + "\n…[обрезано]"
        : result.text;
    return { url: result.url, title: result.title, text: trimmed, blocked: false, tabId: tab.id };
  } catch (err) {
    console.warn("[zo] page capture failed:", err);
    return { url: tab.url || "", title: tab.title || "", text: "", blocked: true, tabId: tab.id };
  }
}

// ===== Action execution on page =====
async function executeAction(tabId, action) {
  if (!tabId) throw new Error("Нет активной вкладки для действия");

  if (action.type === "wait") {
    await new Promise((r) => setTimeout(r, Math.min(action.ms ?? 1000, 10000)));
    return { ok: true };
  }

  if (action.type === "navigate") {
    if (!/^https?:/.test(action.url || "")) throw new Error("navigate: только http(s) URL");
    await chrome.tabs.update(tabId, { url: action.url });
    // подождать загрузки
    await new Promise((resolve) => {
      const listener = (updatedId, info) => {
        if (updatedId === tabId && info.status === "complete") {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, 15000);
    });
    return { ok: true };
  }

  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [action],
    func: (a) => {
      function findEl(sel) {
        try {
          return document.querySelector(sel);
        } catch (e) {
          return null;
        }
      }
      if (a.type === "click") {
        const el = findEl(a.selector);
        if (!el) return { ok: false, error: `Не найден: ${a.selector}` };
        el.scrollIntoView({ block: "center", behavior: "instant" });
        el.click();
        return { ok: true };
      }
      if (a.type === "fill") {
        const el = findEl(a.selector);
        if (!el) return { ok: false, error: `Не найден: ${a.selector}` };
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const value = String(a.value ?? "");
        if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, value);
          else el.value = value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (el.isContentEditable) {
          el.focus();
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, value);
        } else {
          return { ok: false, error: "Элемент не редактируемый" };
        }
        return { ok: true };
      }
      if (a.type === "scroll") {
        const amount = a.amount ?? 600;
        if (a.direction === "top") window.scrollTo({ top: 0, behavior: "smooth" });
        else if (a.direction === "bottom") window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
        else if (a.direction === "up") window.scrollBy({ top: -amount, behavior: "smooth" });
        else window.scrollBy({ top: amount, behavior: "smooth" });
        return { ok: true };
      }
      return { ok: false, error: `Неизвестный тип: ${a.type}` };
    },
  });
  return result || { ok: false, error: "Скрипт ничего не вернул" };
}

// ===== Action block parsing =====
function parseActions(text) {
  const blocks = [];
  const re = /```action\s*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].trim();
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) blocks.push(...parsed);
      else blocks.push(parsed);
    } catch (e) {
      blocks.push({ type: "_invalid", raw, error: String(e?.message || e) });
    }
  }
  return blocks;
}

// ===== SSE streaming =====
async function streamZo({ apiKey, model, input, conversationId, signal, onDelta }) {
  const body = {
    input,
    model_name: model || DEFAULT_MODEL,
    stream: true,
  };
  if (conversationId) body.conversation_id = conversationId;

  const resp = await fetch(ZO_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 300)}`);
  }

  const newConvId = resp.headers.get("x-conversation-id") || conversationId || null;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";

  // SSE parser
  function processEvent(eventName, dataStr) {
    let data;
    try {
      data = JSON.parse(dataStr);
    } catch (e) {
      return;
    }
    if (eventName === "PartStartEvent" && data.part?.part_kind === "text") {
      const chunk = data.part.content || "";
      if (chunk) {
        fullText += chunk;
        onDelta(chunk);
      }
    } else if (eventName === "PartDeltaEvent" && data.delta?.part_delta_kind === "text") {
      const chunk = data.delta.content_delta || "";
      if (chunk) {
        fullText += chunk;
        onDelta(chunk);
      }
    } else if (eventName === "End") {
      // финальный output может отличаться, не используем его
    }
  }

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // SSE events разделены \n\n
    let idx;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const rawEvent = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let eventName = "message";
      const dataLines = [];
      for (const line of rawEvent.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) processEvent(eventName, dataLines.join("\n"));
    }
  }

  return { fullText, conversationId: newConvId };
}

// ===== Turn orchestration =====
async function runTurn({ port, payload }) {
  const { zoApiKey, zoModel } = await chrome.storage.local.get(["zoApiKey", "zoModel"]);
  if (!zoApiKey) {
    port.postMessage({ type: "error", error: "Нет API ключа. Открой настройки ⚙ и вставь ключ." });
    return;
  }

  const controller = new AbortController();
  // регистрируем контроллер на порту чтобы можно было прервать
  port._zoAbort = () => controller.abort();

  let { text, includePage, conversationId } = payload;
  let currentTabId = null;

  // Собираем первое сообщение
  let userInput = text;
  if (includePage) {
    const ctx = await getActiveTabContext();
    if (ctx) {
      currentTabId = ctx.tabId;
      const pageBlock = ctx.blocked
        ? `\n\n[Текущая страница: ${ctx.url} — недоступна для расширения]`
        : `\n\n--- Текущая страница ---\nURL: ${ctx.url}\nTitle: ${ctx.title}\n\n${ctx.text}\n--- конец страницы ---`;
      userInput = `${text}${pageBlock}`;
    }
  }
  // Первый запрос — с system prompt
  let nextInput = `${SYSTEM_PROMPT}\n\n--- сообщение пользователя ---\n${userInput}`;

  try {
    for (let round = 0; round < MAX_ACTION_ROUNDS; round++) {
      if (controller.signal.aborted) break;

      port.postMessage({ type: "round_start", round });

      const { fullText, conversationId: newId } = await streamZo({
        apiKey: zoApiKey,
        model: zoModel,
        input: nextInput,
        conversationId,
        signal: controller.signal,
        onDelta: (chunk) => port.postMessage({ type: "delta", text: chunk }),
      });
      conversationId = newId;
      port.postMessage({ type: "round_end", fullText, conversationId });

      const actions = parseActions(fullText);
      if (!actions.length) {
        port.postMessage({ type: "turn_done", conversationId });
        return;
      }

      // Выполняем действия
      port.postMessage({ type: "actions_executing", actions });
      const results = [];
      for (const a of actions) {
        if (controller.signal.aborted) break;
        if (a.type === "_invalid") {
          results.push({ action: a, ok: false, error: `Невалидный JSON: ${a.error}` });
          port.postMessage({ type: "action_done", action: a, ok: false, error: a.error });
          continue;
        }
        try {
          if (!currentTabId) {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            currentTabId = tab?.id;
          }
          const res = await executeAction(currentTabId, a);
          results.push({ action: a, ...res });
          port.postMessage({ type: "action_done", action: a, ok: res.ok, error: res.error });
          // небольшая пауза чтобы страница успела среагировать
          await new Promise((r) => setTimeout(r, 400));
        } catch (e) {
          const error = String(e?.message || e);
          results.push({ action: a, ok: false, error });
          port.postMessage({ type: "action_done", action: a, ok: false, error });
        }
      }

      if (controller.signal.aborted) break;

      // Свежий снимок страницы для следующего раунда
      const fresh = await getActiveTabContext();
      if (fresh?.tabId) currentTabId = fresh.tabId;
      const pageBlock = !fresh
        ? "[вкладка недоступна]"
        : fresh.blocked
        ? `[Страница ${fresh.url} недоступна]`
        : `URL: ${fresh.url}\nTitle: ${fresh.title}\n\n${fresh.text}`;

      nextInput =
        `Результаты предыдущих действий:\n` +
        results
          .map((r) => `• ${JSON.stringify(r.action)} → ${r.ok ? "ok" : "ошибка: " + r.error}`)
          .join("\n") +
        `\n\n--- свежий снимок страницы ---\n${pageBlock}\n--- конец ---\n\nПродолжай задачу или отвечай текстом если готово.`;
    }

    port.postMessage({
      type: "turn_done",
      conversationId,
      note: "достигнут лимит раундов",
    });
  } catch (err) {
    if (controller.signal.aborted || err?.name === "AbortError") {
      port.postMessage({ type: "aborted", conversationId });
    } else {
      console.error("[zo] turn error:", err);
      port.postMessage({ type: "error", error: String(err?.message || err) });
    }
  }
}

// ===== Port connections =====
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "zo-chat") return;

  port.onMessage.addListener((msg) => {
    if (msg?.type === "start") {
      runTurn({ port, payload: msg.payload || {} });
    } else if (msg?.type === "abort") {
      port._zoAbort?.();
    }
  });

  port.onDisconnect.addListener(() => {
    port._zoAbort?.();
  });
});
