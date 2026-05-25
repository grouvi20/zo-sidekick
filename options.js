const apiKeyEl = document.getElementById("apiKey");
const modelEl = document.getElementById("model");
const statusEl = document.getElementById("status");

async function load() {
  const { zoApiKey = "", zoModel = "anthropic:claude-opus-4-7" } =
    await chrome.storage.local.get(["zoApiKey", "zoModel"]);
  apiKeyEl.value = zoApiKey;
  modelEl.value = zoModel;
}

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = `status ${kind}`;
}

document.getElementById("save").addEventListener("click", async () => {
  const zoApiKey = apiKeyEl.value.trim();
  const zoModel = modelEl.value;
  await chrome.storage.local.set({ zoApiKey, zoModel });
  setStatus("Сохранено ✓", "ok");
});

document.getElementById("test").addEventListener("click", async () => {
  const key = apiKeyEl.value.trim();
  const model = modelEl.value;
  if (!key) {
    setStatus("Введи ключ", "err");
    return;
  }
  setStatus("Проверяю…");
  try {
    const res = await fetch("https://api.zo.computer/zo/ask", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        input: "Ответь одним словом: ok",
        model_name: model,
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      setStatus(`Ошибка ${res.status}: ${text}`, "err");
      return;
    }
    const data = await res.json();
    setStatus(`Ответ Zo: ${String(data.output).slice(0, 200)}`, "ok");
  } catch (err) {
    setStatus(`Сбой: ${err.message}`, "err");
  }
});

load();
