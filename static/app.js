const loginView = document.querySelector("#login");
const appView = document.querySelector("#app");
const loginForm = document.querySelector("#login-form");
const loginError = document.querySelector("#login-error");
const board = document.querySelector("#board");
const confirmBox = document.querySelector("#confirm");
const confirmText = document.querySelector("#confirm-text");
const banner = document.querySelector("#banner");
const county = document.querySelector("#county");

let pending = null;
let pendingOpts = {};
let overviewTimer = 0;
let logTimer = 0;
let mapTimer = 0;
let mapState = null;
let mapFocusName = "";
let picked = "";
let commandSpecs = [];
let countyReady = false;
let pickedVehicleId = null;
let vehicleTimer = 0;

function showLogin(message) {
  appView.hidden = true;
  loginView.hidden = false;
  loginError.hidden = !message;
  loginError.textContent = message || "";
  window.clearInterval(overviewTimer);
  window.clearInterval(logTimer);
  window.clearInterval(mapTimer);
}

function showApp() {
  loginView.hidden = true;
  appView.hidden = false;
  refresh();
  refreshLogs();
  refreshMap();
  loadCommands();
  window.clearInterval(overviewTimer);
  window.clearInterval(logTimer);
  window.clearInterval(mapTimer);
  overviewTimer = window.setInterval(refresh, 5000);
  logTimer = window.setInterval(refreshLogs, 10000);
  mapTimer = window.setInterval(refreshMap, 20000);
}

async function request(url, options) {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && url !== "/api/login") {
    showLogin("先登录");
    throw new Error("先登录");
  }
  if (!response.ok) throw new Error(data.error || "没完成");
  return data;
}

function plainServiceError(text) {
  const raw = text || "";
  if (/password is required|interactive authentication required/i.test(raw)) {
    return "没能开关游戏服。系统没有把这项权限交给面板。";
  }
  return raw;
}

let stickyNoteKey = "";

function note(text, kind) {
  if (!text) {
    stickyNoteKey = "";
    return;
  }
  const k = kind || "info";
  // overview 轮询错误去重，避免每 5 秒冒泡
  if (k === "error") {
    const key = text;
    if (key === stickyNoteKey) return;
    stickyNoteKey = key;
  } else {
    stickyNoteKey = "";
  }
  toast(text, "", k);
}

function ask(text, action, opts = {}) {
  pending = action;
  pendingOpts = opts || {};
  confirmText.textContent = text;
  const yes = document.querySelector("#confirm-yes");
  const no = document.querySelector("#confirm-no");
  const card = confirmBox.querySelector(".confirm-card");
  const title = document.querySelector("#confirm-title");
  const danger = Boolean(pendingOpts.danger);
  if (title) title.textContent = pendingOpts.title || (danger ? "危险操作" : "请确认");
  yes.textContent = pendingOpts.confirmLabel || (danger ? "确认执行" : "继续");
  yes.className = danger ? "danger" : "primary";
  card.classList.toggle("is-danger", danger);
  confirmBox.hidden = false;
  (danger ? no : yes).focus();
}

function closeAsk() {
  pending = null;
  pendingOpts = {};
  const yes = document.querySelector("#confirm-yes");
  const card = confirmBox.querySelector(".confirm-card");
  yes.disabled = false;
  yes.textContent = "确认执行";
  yes.className = "danger";
  if (card) card.classList.remove("is-danger");
  confirmBox.hidden = true;
}

confirmBox.addEventListener("click", (event) => {
  if (event.target === confirmBox) closeAsk();
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const preview = document.querySelector("#mod-preview");
  const passwords = document.querySelector("#password-box");
  if (passwords && !passwords.hidden) {
    passwords.hidden = true;
    return;
  }
  if (preview && !preview.hidden) {
    closeModPreview();
    return;
  }
  if (!confirmBox.hidden) closeAsk();
});

async function busy(button, label, task) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await task();
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function showReply(label, text) {
  const reply = text || "服务器没有返回文字";
  toast(label || "命令", reply, replyBad(reply) ? "error" : "ok");
  const local = document.querySelector("#map-reply");
  if (local) local.textContent = reply;
}

function toast(title, text, kind) {
  const stack = document.querySelector("#toasts");
  if (!stack) return;
  const k = kind || "info";
  const item = document.createElement("article");
  item.className = "toast " + (k === "error" ? "error" : k === "ok" ? "ok" : "info");
  item.dataset.kind = k;
  const heading = document.createElement("strong");
  heading.textContent = title || (k === "ok" ? "完成" : k === "error" ? "注意" : "消息");
  item.append(heading);
  if (text) {
    const body = document.createElement("p");
    body.textContent = text;
    item.append(body);
  }
  item.addEventListener("click", () => item.remove());
  stack.append(item);
  while (stack.children.length > 5) stack.firstElementChild.remove();
  window.setTimeout(() => {
    if (item.isConnected) item.remove();
  }, k === "error" ? 9000 : 4800);
}

function replyBad(text) {
  return /unknown|error|fail|invalid|not found|only be|cannot|没有|无法|找不到|认不得/i.test(text || "");
}

function replaceList(id, rows, emptyText, renderRow) {
  const list = document.querySelector(id);
  list.replaceChildren();
  if (!rows.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = emptyText;
    list.append(item);
    return;
  }
  for (const row of rows) list.append(renderRow(row));
}

function renderPlayers(data) {
  const accounts = data.accounts || (data.players || []).map((name) => ({
    name,
    role: "",
    roleLabel: "",
    seen: "",
    online: true,
  }));
  const online = accounts.filter((account) => account.online);
  document.querySelector("#count").textContent = `${online.length} / ${accounts.length}`;
  const datalist = document.querySelector("#online-names");
  datalist.replaceChildren();
  for (const account of online) {
    const option = document.createElement("option");
    option.value = account.name;
    datalist.append(option);
  }
  if (picked && !accounts.some((account) => account.name === picked)) picked = "";
  const current = accounts.find((account) => account.name === picked);
  replaceList("#players", accounts, data.playerError || "还没有注册账号", (account) => {
    const item = document.createElement("li");
    item.classList.toggle("is-on", account.name === picked);
    item.classList.toggle("is-live", account.online);
    item.classList.toggle("is-off", !account.online);
    const copy = document.createElement("span");
    copy.className = "player-copy";
    const title = document.createElement("span");
    title.textContent = account.name;
    const meta = document.createElement("span");
    meta.className = "player-meta";
    const bits = [];
    if (account.roleLabel) bits.push(account.roleLabel);
    bits.push(account.online ? "在线" : (account.seen ? `上次 ${account.seen.slice(5, 16)}` : "还没进过"));
    meta.textContent = bits.join(" · ");
    copy.append(title, meta);
    item.append(copy);
    item.addEventListener("click", () => {
      picked = account.name;
      renderPlayers(data);
    });
    return item;
  });
  const desk = document.querySelector("#picked");
  const actions = document.querySelector("#player-actions");
  const access = document.querySelector("#access-form");
  const ready = Boolean(current);
  actions.hidden = !ready;
  access.hidden = !ready;
  desk.textContent = ready
    ? (current.online ? current.name : `${current.name} · 不在线。踢出和状态要等他进来，封禁和权限可以现在改。`)
    : "先从左边选一个账号。";
  for (const button of actions.querySelectorAll("button")) {
    button.disabled = ready && !current.online && button.dataset.act !== "ban";
  }
  if (current && current.role) {
    const select = document.querySelector("#access-level");
    if ([...select.options].some((option) => option.value === current.role)) select.value = current.role;
  }
}

function renderRules(rules) {
  const list = document.querySelector("#rules");
  const password = document.querySelector("#join-password");
  const draft = password && document.activeElement === password ? password.value : "";
  list.replaceChildren();
  const shown = rules.filter((rule) => rule.kind !== "name");
  if (!shown.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "没有读到服规";
    list.append(empty);
    return;
  }
  const ordered = [
    ...shown.filter((rule) => rule.kind === "password"),
    ...shown.filter((rule) => rule.kind !== "password"),
  ];
  for (const rule of ordered) {
    const item = document.createElement("li");
    if (rule.kind === "password") item.classList.add("rule-lead");
    const label = document.createElement("span");
    label.textContent = rule.label;
    const side = document.createElement("span");
    side.className = "rule-side";
    if (rule.kind === "password") {
      const state = document.createElement("span");
      state.textContent = rule.value;
      const input = document.createElement("input");
      input.id = "join-password";
      input.type = "password";
      input.placeholder = "新密码，留空则去掉";
      input.autocomplete = "new-password";
      input.value = draft;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quiet";
      button.textContent = "保存";
      button.addEventListener("click", () => saveRule("Password", input.value));
      side.append(state, input, button);
    } else {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "switch";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-checked", rule.enabled ? "true" : "false");
      toggle.setAttribute("aria-label", `${rule.label}，${rule.value}`);
      const state = document.createElement("span");
      state.className = "switch-state";
      state.textContent = rule.value;
      const track = document.createElement("span");
      track.className = "switch-track";
      track.append(document.createElement("span"));
      track.lastChild.className = "switch-knob";
      toggle.append(state, track);
      toggle.addEventListener("click", () => saveRule(rule.key, !rule.enabled));
      side.append(toggle);
    }
    item.append(label, side);
    list.append(item);
  }
}

let editingName = false;

function closeServerName() {
  editingName = false;
  document.querySelector("#server-name").hidden = false;
  document.querySelector("#server-name-edit").hidden = false;
  document.querySelector("#server-name-form").hidden = true;
}

function openServerNameEdit() {
  if (editingName) return;
  editingName = true;
  const input = document.querySelector("#server-name-input");
  input.value = document.querySelector("#server-name").textContent;
  document.querySelector("#server-name").hidden = true;
  document.querySelector("#server-name-edit").hidden = true;
  document.querySelector("#server-name-form").hidden = false;
  input.focus();
  input.select();
}

document.querySelector("#server-name-edit").addEventListener("click", openServerNameEdit);

document.querySelector("#server-name-cancel").addEventListener("click", closeServerName);
document.querySelector("#server-name-input").addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeServerName();
});
document.querySelector("#server-name-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const value = document.querySelector("#server-name-input").value.trim();
  if (!value) {
    toast("没有完成", "列表名称不能空着", "error");
    return;
  }
  request("/api/rules", {
    method: "POST",
    body: JSON.stringify({ key: "PublicName", value }),
  }).then((data) => {
    closeServerName();
    document.querySelector("#server-name").textContent = value;
    toast("列表名称", data.changed && data.changed.length ? "已写入，重启游戏服后别人才能看到新名字" : "名称没有改动", "ok");
    refresh();
  }).catch((error) => toast("没有完成", error.message, "error"));
});

function saveRule(key, value) {
  const turning = key === "PublicName"
    ? `把列表名称改成「${value}」`
    : key === "Password" ? (value ? "设置进服密码" : "去掉进服密码") : "改这项服规";
  ask(`${turning}？写入配置后要重启游戏服才生效，这次不会重启。`, () => request("/api/rules", {
    method: "POST",
    body: JSON.stringify(key === "Password" || key === "PublicName" ? { key, value } : { key, enabled: value }),
  }).then((data) => {
    toast("服规", data.changed && data.changed.length ? "已写入，重启游戏服后生效" : "服规没有改动", "ok");
    refresh();
  }).catch((error) => toast("没有完成", error.message, "error")), {
    confirmLabel: "确认写入",
    danger: key === "Password",
  });
}

function renderMods(data) {
  modCatalog = data.modChoices && data.modChoices.length
    ? data.modChoices
    : (data.mods || []).map((mod) => ({ ...mod, enabled: true, name: mod.name || mod.id }));
  paintModRows();
}

function paintModRows() {
  hideModClash();
  const list = document.querySelector("#mods");
  const query = (document.querySelector("#mod-search").value || "").trim().toLowerCase();
  const onlyEnabled = document.querySelector("#mod-enabled-only").checked;
  const choices = modCatalog.filter((mod) => {
    if (onlyEnabled && !mod.enabled) return false;
    if (!query) return true;
    return `${mod.name || ""} ${mod.id || ""} ${mod.workshop || ""}`.toLowerCase().includes(query);
  });
  list.replaceChildren();
  const modCount = document.querySelector("#mod-count");
  if (modCount) {
    const on = modCatalog.filter((m) => m.enabled).length;
    modCount.innerHTML = modCatalog.length
      ? `启用 <strong>${on}</strong> / ${modCatalog.length}`
      : "";
  }
  if (!choices.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = modCatalog.length ? "没有符合的模组" : "服务器上还没有模组";
    list.append(empty);
    return;
  }
  for (const mod of choices) {
    const item = document.createElement("li");
    item.className = "mod-row" + (mod.enabled ? " is-on" : "");
    const label = mod.name || mod.id || (mod.workshop ? `工坊 ${mod.workshop}` : "未命名模组");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "mod-check";
    toggle.setAttribute("role", "checkbox");
    toggle.setAttribute("aria-checked", mod.enabled ? "true" : "false");
    toggle.setAttribute("aria-label", `${label}，${mod.enabled ? "启用" : "停用"}`);
    toggle.textContent = mod.enabled ? "✓" : "";
    if (mod.id) toggle.addEventListener("click", () => saveMod(mod, !mod.enabled));
    else toggle.disabled = true;
    const icon = document.createElement("img");
    icon.className = "mod-icon";
    icon.alt = "";
    if (mod.poster && mod.workshop && mod.id) {
      icon.src = `/api/mod-poster?workshop=${encodeURIComponent(mod.workshop)}&id=${encodeURIComponent(mod.id)}`;
      icon.addEventListener("error", () => { icon.hidden = true; });
    } else {
      icon.hidden = true;
    }
    const copy = document.createElement("div");
    copy.className = "mod-name";
    const title = document.createElement("span");
    title.className = "mod-title";
    title.textContent = label;
    title.title = label;
    copy.append(title);
    const subBits = [];
    if (mod.id && mod.name && mod.id !== mod.name) subBits.push(mod.id);
    if (mod.workshop) subBits.push(`工坊 ${mod.workshop}`);
    if (subBits.length) {
      const sub = document.createElement("span");
      sub.className = "mod-sub";
      sub.textContent = subBits.join(" · ");
      sub.title = subBits.join(" · ");
      copy.append(sub);
    }
    item._mod = mod;
    item.append(toggle, icon, copy);
    list.append(item);
  }
}

let modCatalog = [];
let clashRow = null;

function hideModClash() {
  clashRow = null;
  const box = document.querySelector("#mod-clash");
  box.hidden = true;
  box.replaceChildren();
}

function showModClash(row) {
  const mod = row._mod;
  const incompatible = (mod && mod.incompatible) || [];
  const missing = (mod && mod.missing) || [];
  const box = document.querySelector("#mod-clash");
  if (!mod || (!incompatible.length && !missing.length)) {
    hideModClash();
    return;
  }
  if (clashRow === row && !box.hidden) return;
  clashRow = row;
  box.replaceChildren();
  if (incompatible.length) {
    const head = document.createElement("p");
    head.textContent = "与以下内容不兼容:";
    const names = document.createElement("ul");
    for (const other of incompatible) {
      const line = document.createElement("li");
      line.textContent = other;
      names.append(line);
    }
    box.append(head, names);
  }
  if (missing.length) {
    const need = document.createElement("p");
    need.className = "need";
    need.textContent = "需要: " + missing.join("、");
    box.append(need);
  }
  box.hidden = false;
  const rect = row.getBoundingClientRect();
  const width = box.offsetWidth;
  const height = box.offsetHeight;
  let left = rect.left + Math.min(240, rect.width * 0.48);
  let top = rect.top;
  if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8);
  if (top + height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - height - 8);
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
}

const modList = document.querySelector("#mods");
modList.addEventListener("mouseover", (event) => {
  const row = event.target.closest(".mod-row");
  if (!row) return;
  showModClash(row);
});
modList.addEventListener("mouseleave", hideModClash);
modList.addEventListener("scroll", hideModClash);

const modCovers = new Map();
const modCoverWait = new Set();

function paintModCover(workshop, item) {
  document.querySelectorAll(`#mods img[data-workshop="${workshop}"]`).forEach((image) => {
    image.hidden = !(item && item.preview);
    image.src = (item && item.preview) || "";
    image.alt = (item && item.title) || "";
  });
}

function ensureModCover(workshop) {
  if (!workshop || modCovers.has(workshop) || modCoverWait.has(workshop)) return;
  modCoverWait.add(workshop);
  request(`/api/workshop?q=${encodeURIComponent(workshop)}`).then((item) => {
    modCovers.set(workshop, item);
    paintModCover(workshop, item);
  }).catch(() => {
    modCovers.set(workshop, null);
  }).finally(() => {
    modCoverWait.delete(workshop);
  });
}

function openModPreview(mod) {
  if (!mod.workshop) {
    toast("预览", "这个模组没有创意工坊编号", "error");
    return;
  }
  const show = (item) => {
    const box = document.querySelector("#mod-preview");
    const image = document.querySelector("#mod-preview-image");
    image.hidden = !item.preview;
    image.src = item.preview || "";
    image.alt = item.title || mod.id;
    document.querySelector("#mod-preview-title").textContent = item.title || mod.id;
    const size = item.bytes ? formatBytes(item.bytes) : "";
    document.querySelector("#mod-preview-meta").textContent = [mod.id, item.id, size].filter(Boolean).join(" · ");
    document.querySelector("#mod-preview-text").textContent = item.summary || "Steam 没有写介绍。";
    const link = document.querySelector("#mod-preview-link");
    link.href = `https://steamcommunity.com/sharedfiles/filedetails/?id=${item.id}`;
    box.hidden = false;
  };
  const known = modCovers.get(mod.workshop);
  if (known) {
    show(known);
    return;
  }
  request(`/api/workshop?q=${encodeURIComponent(mod.workshop)}`).then((item) => {
    modCovers.set(mod.workshop, item);
    paintModCover(mod.workshop, item);
    show(item);
  }).catch((error) => toast("预览", error.message, "error"));
}

function closeModPreview() {
  const box = document.querySelector("#mod-preview");
  box.hidden = true;
  document.querySelector("#mod-preview-image").removeAttribute("src");
}

document.querySelector("#mod-preview").addEventListener("click", (event) => {
  if (event.target.id === "mod-preview") closeModPreview();
});
document.querySelector("#mod-preview-close").addEventListener("click", closeModPreview);
document.querySelector("#mod-preview-image").addEventListener("error", (event) => {
  event.currentTarget.hidden = true;
});

function saveMod(mod, enabled) {
  const previous = mod.enabled;
  mod.enabled = enabled;
  paintModRows();
  const send = () => request("/api/mods", {
    method: "POST",
    body: JSON.stringify({ id: mod.id, enabled, workshop: mod.workshop || "" }),
  });
  send().catch((error) => {
    if (error.message !== "Failed to fetch") throw error;
    return new Promise((resolve) => window.setTimeout(resolve, 700)).then(send);
  }).then(() => refresh()).catch((error) => {
    mod.enabled = previous;
    paintModRows();
    toast("没有完成", error.message === "Failed to fetch" ? "面板这一下没连上，再点一次" : error.message, "error");
  });
}

function renderPairs(id, rows, emptyText) {
  replaceList(id, rows, emptyText, (row) => {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = row.label || row.id;
    const value = document.createElement("span");
    value.textContent = row.value || row.workshop || "没有创意工坊编号";
    item.append(label, value);
    return item;
  });
}

function formatBytes(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = number;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 10 || index === 0 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[index]}`;
}

function setBar(selector, fraction) {
  const bar = document.querySelector(selector);
  if (!bar) return;
  const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
  bar.style.width = `${Math.round(clamped * 100)}%`;
}

function render(data) {
  document.querySelector("#sample").hidden = !data.sample;
  if (!editingName) document.querySelector("#server-name").textContent = data.publicName || "家用服务器";
  const uptimeText = data.uptimeText || "没有在运行";
  const stateText = data.stateLabel || "";
  const rconText = data.rconLabel || "—";
  document.querySelector("#uptime").textContent = uptimeText;
  document.querySelector("#state").textContent = stateText;
  document.querySelector("#rcon").textContent = rconText;
  document.querySelector("#hero-state").textContent = stateText || "—";
  document.querySelector("#hero-uptime").textContent = uptimeText;
  document.querySelector("#hero-rcon").textContent = rconText;
  document.querySelector("#place").textContent = data.map || "—";
  document.querySelector("#port").textContent = data.port ? `${data.port} / ${data.udpPort || "—"}` : "—";
  document.querySelector("#max").textContent = data.maxPlayers ? `${(data.players || []).length} / ${data.maxPlayers}` : "—";
  document.querySelector("#listed").textContent = !data.public ? "关着" : (data.open ? "开着" : "开着，但要白名单");
  const usage = data.usage || {};
  document.querySelector("#cpu").textContent = usage.cpu == null ? "—" : `${usage.cpu}%`;
  document.querySelector("#mem").textContent = usage.memTotal ? `${formatBytes(usage.memUsed)} / ${formatBytes(usage.memTotal)}` : "—";
  document.querySelector("#disk").textContent = usage.diskTotal ? `${formatBytes(usage.diskUsed)} / ${formatBytes(usage.diskTotal)}` : "—";
  document.querySelector("#game-mem").textContent = usage.gameMem ? formatBytes(usage.gameMem) : "—";
  setBar("#cpu-bar", usage.cpu == null ? 0 : usage.cpu / 100);
  setBar("#mem-bar", usage.memTotal ? usage.memUsed / usage.memTotal : 0);
  setBar("#disk-bar", usage.diskTotal ? usage.diskUsed / usage.diskTotal : 0);
  const stateKey = data.failed ? "failed" : (data.running ? "on" : "off");
  board.dataset.state = stateKey;
  const statusHero = document.querySelector('[data-role="status"]');
  if (statusHero) statusHero.dataset.state = stateKey;
  const lamp = document.querySelector("#lamp");
  lamp.classList.toggle("on", Boolean(data.running) && !data.failed);
  lamp.classList.toggle("failed", Boolean(data.failed));
  renderPlayers(data);
  renderMods(data);
  renderRules(data.rules || []);
  paintPower(data);
  paintTun(data.tun);
  paintWorkshopQueue(data.workshopJob);
  if (queueActive(data.workshopJob)) watchWorkshopJob();
  if (data.configError) note(plainServiceError(data.configError), "error");
  else if (data.rconError && data.running) note(data.rconError, "error");
  else stickyNoteKey = "";
}

async function refresh() {
  try {
    render(await request("/api/overview"));
  } catch (error) {
    if (error.message !== "先登录") note(error.message || "面板暂时联系不上", "error");
  }
}

let lastLogKey = null;

async function refreshLogs() {
  try {
    const data = await request("/api/logs");
    const logs = document.querySelector("#logs");
    const lines = data.lines || [];
    const key = lines.join("\n");
    if (key !== lastLogKey) {
      lastLogKey = key;
      logs.textContent = key || data.error || "日志是空的";
      logs.scrollTop = logs.scrollHeight;
    }
    replaceList("#visits", data.visits || [], data.error || "还没有进出记录", (row) => {
      const item = document.createElement("li");
      const time = document.createElement("span");
      time.className = "when";
      time.textContent = String(row.time || "").split(" ").pop().split(".")[0];
      const body = document.createElement("span");
      body.textContent = row.name ? `${row.name} ${row.action}` : row.action;
      item.append(time, body);
      return item;
    });
    replaceList("#chat", data.chat || [], "还没有聊天", (row) => {
      const item = document.createElement("li");
      const time = document.createElement("span");
      time.className = "when";
      time.textContent = String(row.time || "").split(" ").pop().split(".")[0];
      const body = document.createElement("span");
      body.textContent = row.text;
      item.append(time, body);
      return item;
    });
  } catch (error) {
    if (error.message !== "先登录") document.querySelector("#logs").textContent = error.message;
  }
}

function showView(name) {
  for (const button of document.querySelectorAll(".nav button")) {
    button.classList.toggle("is-on", button.dataset.view === name);
  }
  for (const view of document.querySelectorAll(".view")) {
    view.hidden = view.id !== `view-${name}`;
  }
  if (name === "map") {
    ensureCounty();
    drawMap();
  }
  if (name === "world") loadSandbox();
  if (name === "files") loadFiles();
  const pane = document.querySelector("#pane");
  if (pane) pane.scrollTop = 0;
}

document.querySelector(".nav").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button) showView(button.dataset.view);
});

function runCommand(id, fields, danger, label) {
  const go = () => request("/api/command", {
    method: "POST",
    body: JSON.stringify({ id, fields }),
  }).then((data) => {
    showReply(data.label || label, data.reply);
    refresh();
  });
  if (danger) {
    ask(`执行「${label}」？`, go, { danger: true, confirmLabel: `确认${label}` });
  } else {
    go().catch((error) => toast("没有完成", error.message, "error"));
  }
}

function fieldControl(field) {
  if (field.kind === "select") {
    const select = document.createElement("select");
    select.name = field.name;
    for (const optionName of field.options || []) {
      const option = document.createElement("option");
      option.value = optionName;
      option.textContent = ({
        user: "普通玩家",
        priority: "优先",
        observer: "观察",
        gm: "游戏主持",
        moderator: "协管",
        admin: "管理员",
      })[optionName] || optionName;
      select.append(option);
    }
    return select;
  }
  if (field.kind === "check") {
    const wrap = document.createElement("label");
    wrap.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = field.name;
    wrap.append(input, document.createTextNode(field.label));
    return wrap;
  }
  const input = document.createElement("input");
  input.name = field.name;
  input.type = field.kind === "password" ? "password" : field.kind === "number" ? "number" : "text";
  input.placeholder = field.placeholder || "";
  if (field.kind === "player") input.setAttribute("list", "online-names");
  if (field.min != null) input.min = String(field.min);
  if (field.max != null) input.max = String(field.max);
  return input;
}

const COMMAND_GROUP_ICONS = {
  "服务器": '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  "账号": '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>',
  "处罚": '<path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.3-7.5 9.5-4.4-1.2-7.5-4.9-7.5-9.5V6z"/><path d="M12 8v4.5M12 16h.01"/>',
  "传送": '<path d="M4 12h15"/><path d="M13 6l6 6-6 6"/>',
  "状态": '<path d="M12 3l2.2 5.6L20 11l-5.8 2.4L12 19l-2.2-5.6L4 11l5.8-2.4z"/>',
  "发放": '<rect x="3.5" y="8" width="17" height="12.5" rx="2"/><path d="M3.5 12.5h17M12 8v12.5"/><path d="M12 8c-1.5-3.5-5.5-3.8-5.5-1.3C6.5 8 9.5 8 12 8zm0 0c1.5-3.5 5.5-3.8 5.5-1.3C17.5 8 14.5 8 12 8z"/>',
  "世界": '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.6 2.4 3.8 5.2 3.8 8.5s-1.2 6.1-3.8 8.5c-2.6-2.4-3.8-5.2-3.8-8.5S9.4 5.9 12 3.5z"/>',
};
const COMMAND_GROUP_FALLBACK_ICON = '<path d="M5 7l5 5-5 5"/><path d="M12 17h7"/>';

function commandGroupIcon(group) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = COMMAND_GROUP_ICONS[group] || COMMAND_GROUP_FALLBACK_ICON;
  return svg;
}

function renderCommands(specs) {
  const boardNode = document.querySelector("#command-board");
  boardNode.replaceChildren();
  const groups = new Map();
  for (const spec of specs) {
    if (!groups.has(spec.group)) groups.set(spec.group, []);
    groups.get(spec.group).push(spec);
  }
  const root = document.createElement("div");
  root.className = "groups";
  for (const [group, items] of groups) {
    const section = document.createElement("section");
    section.dataset.group = group;
    const head = document.createElement("button");
    head.type = "button";
    head.className = "group-head";
    head.setAttribute("aria-expanded", "false");
    const mark = document.createElement("span");
    mark.className = "group-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.append(commandGroupIcon(group));
    const copy = document.createElement("span");
    copy.className = "group-copy";
    const name = document.createElement("span");
    name.className = "group-name";
    name.textContent = group;
    const preview = document.createElement("span");
    preview.className = "group-preview";
    const labels = items.slice(0, 5).map((spec) => spec.label);
    preview.textContent = labels.join(" · ") + (items.length > labels.length ? " · …" : "");
    copy.append(name, preview);
    const count = document.createElement("span");
    count.className = "group-count";
    count.textContent = `${items.length} 条`;
    const chevron = document.createElement("span");
    chevron.className = "group-chev";
    chevron.setAttribute("aria-hidden", "true");
    head.append(mark, copy, count, chevron);
    head.addEventListener("click", () => {
      if (expanded.has(group)) expanded.delete(group);
      else expanded.add(group);
      applyExpansion();
    });
    const cards = document.createElement("div");
    cards.className = "cmd-list";
    cards.hidden = true;
    for (const spec of items) {
      const row = document.createElement("article");
      row.className = "cmd";
      const line = document.createElement("button");
      line.type = "button";
      line.className = "cmd-line";
      const dot = document.createElement("span");
      dot.className = "cmd-dot";
      if (spec.danger) dot.classList.add("is-danger");
      const name = document.createElement("span");
      name.className = "cmd-name";
      name.textContent = spec.label;
      const official = document.createElement("code");
      official.textContent = spec.official;
      const help = document.createElement("span");
      help.className = "cmd-help";
      help.textContent = spec.help;
      const chevron = document.createElement("span");
      chevron.className = "cmd-chevron";
      chevron.setAttribute("aria-hidden", "true");
      line.append(dot, name, official, help, chevron);
      const card = document.createElement("form");
      card.className = "cmd-body";
      card.hidden = true;
      for (const field of spec.fields || []) {
        const control = fieldControl(field);
        if (field.kind === "check") {
          card.append(control);
        } else {
          const label = document.createElement("label");
          label.append(document.createTextNode(field.label), control);
          card.append(label);
        }
      }
      const submit = document.createElement("button");
      submit.type = "submit";
      submit.textContent = spec.label;
      submit.className = spec.danger ? "danger" : "primary";
      card.append(submit);
      line.addEventListener("click", () => {
        const opening = card.hidden;
        for (const other of document.querySelectorAll(".cmd-body")) other.hidden = true;
        for (const otherRow of document.querySelectorAll(".cmd.is-open")) otherRow.classList.remove("is-open");
        card.hidden = !opening;
        row.classList.toggle("is-open", opening);
      });
      card.addEventListener("submit", (event) => {
        event.preventDefault();
        const fields = {};
        for (const field of spec.fields || []) {
          const input = card.elements[field.name];
          if (field.kind === "check") fields[field.name] = input.checked;
          else fields[field.name] = input.value.trim();
          if (field.required !== false && field.kind !== "check" && !fields[field.name]) {
            toast("先填一下", `先填写${field.label}`, "error");
            return;
          }
        }
        runCommand(spec.id, fields, spec.danger, spec.label);
      });
      row.dataset.group = group;
      row.dataset.search = `${group} ${spec.label} ${spec.official} ${spec.help}`.toLowerCase();
      row.append(line, card);
      cards.append(row);
    }
    section.append(head, cards);
    root.append(section);
  }
  boardNode.append(root);
  renderCommandChips();
  applyCommandFilter();
}

let commandGroup = "";
let expanded = new Set();

function applyExpansion() {
  for (const section of document.querySelectorAll("#command-board .groups > section")) {
    const open = expanded.has(section.dataset.group);
    const head = section.querySelector(".group-head");
    const list = section.querySelector(".cmd-list");
    section.classList.toggle("is-expanded", open);
    if (head) {
      head.classList.toggle("is-open", open);
      head.setAttribute("aria-expanded", String(open));
    }
    if (list) list.hidden = !open;
  }
  // balance the 2-column category grid: a lone trailing collapsed card spans both columns
  let run = [];
  const flush = () => {
    run.forEach((sec, i) => sec.classList.toggle("is-wide", run.length % 2 === 1 && i === run.length - 1));
    run = [];
  };
  for (const section of document.querySelectorAll("#command-board .groups > section")) {
    if (section.hidden || section.classList.contains("is-expanded")) flush();
    else run.push(section);
  }
  flush();
}

function renderCommandChips() {
  const box = document.querySelector("#command-groups");
  box.replaceChildren();
  const names = [""];
  for (const spec of commandSpecs) {
    if (!names.includes(spec.group)) names.push(spec.group);
  }
  for (const name of names) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = commandGroup === name ? "is-on" : "quiet";
    button.setAttribute("aria-pressed", String(commandGroup === name));
    const label = document.createElement("span");
    label.textContent = name || "全部";
    const badge = document.createElement("span");
    badge.className = "pill-count";
    badge.textContent = String(name ? commandSpecs.filter((spec) => spec.group === name).length : commandSpecs.length);
    button.append(label, badge);
    button.addEventListener("click", () => {
      commandGroup = name;
      renderCommandChips();
      applyCommandFilter();
    });
    box.append(button);
  }
}

function applyCommandFilter() {
  const query = document.querySelector("#command-search").value.trim().toLowerCase();
  expanded.clear();
  for (const section of document.querySelectorAll("#command-board .groups > section")) {
    const group = section.dataset.group;
    const groupOk = !commandGroup || group === commandGroup;
    let visible = 0;
    for (const card of section.querySelectorAll(".cmd")) {
      const textOk = !query || (card.dataset.search || "").includes(query);
      const show = groupOk && textOk;
      card.hidden = !show;
      if (show) visible += 1;
    }
    section.hidden = visible === 0;
    const shouldExpand = query ? visible > 0 : Boolean(commandGroup && group === commandGroup);
    if (shouldExpand) expanded.add(group);
  }
  applyExpansion();
  const empty = document.querySelector("#command-empty");
  if (empty) {
    const anyVisible = [...document.querySelectorAll("#command-board .groups > section")].some((section) => !section.hidden);
    empty.hidden = anyVisible;
  }
}

document.querySelector("#command-search").addEventListener("input", applyCommandFilter);

async function loadCommands() {
  try {
    const data = await request("/api/commands");
    commandSpecs = data.commands || [];
    renderCommands(commandSpecs);
  } catch (error) {
    if (error.message !== "先登录") note(error.message, "error");
  }
}

document.querySelector("#player-actions").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || !picked) return;
  const act = button.dataset.act;
  const plan = {
    kick: ["kickuser", { username: picked }, true],
    ban: ["banuser", { username: picked, ip: false }, true],
    "voice-off": ["voiceban", { username: picked, blocked: true }, false],
    "voice-on": ["voiceban", { username: picked, blocked: false }, false],
    "god-on": ["godmode", { username: picked, enabled: true }, false],
    "god-off": ["godmode", { username: picked, enabled: false }, false],
    "ghost-on": ["invisible", { username: picked, enabled: true }, false],
    "ghost-off": ["invisible", { username: picked, enabled: false }, false],
    "clip-on": ["noclip", { username: picked, enabled: true }, false],
    "clip-off": ["noclip", { username: picked, enabled: false }, false],
  }[act];
  if (plan) runCommand(plan[0], plan[1], plan[2], button.textContent);
});

document.querySelector("#access-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!picked) return;
  runCommand("setaccesslevel", {
    username: picked,
    level: document.querySelector("#access-level").value,
  }, true, "设置权限");
});

const TILE_CDN = "https://tiles.pzmap.org/42.20.0/base/layer0_files/";
const MAP = {
  root: "/tiles/",
  tileSize: 2048,
  maxLevel: 22,
  x0: 1040384,
  y0: -139296,
  half: 64,
  quarter: 32,
};
const MAP_PIXEL = { width: 2318656, height: 1019040 };
const view = { x: 10646, y: 9654, scale: 0.2 };
const COLOR = {
  bg: "#0a0e0b",
  ink: "#eaf2ea",
  amber: "#f2a63b",
  dead: "#e0554b",
  vehicle: "#6fb3d9",
  font: '13px -apple-system, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif',
};
const tileCache = new Map();
const tileQueue = [];
const tileQueued = new Set();
let tileWanted = new Set();
let tileActive = 0;
const TILE_FETCHES = 4;
let spot = null;
let mapDrag = null;

function worldToPixel(x, y) {
  return {
    x: MAP.x0 + (x - y) * MAP.half,
    y: MAP.y0 + (x + y) * MAP.quarter,
  };
}

function pixelToWorld(px, py) {
  const dx = px - MAP.x0;
  const dy = py - MAP.y0;
  return {
    x: dx / (2 * MAP.half) + dy / (2 * MAP.quarter),
    y: -dx / (2 * MAP.half) + dy / (2 * MAP.quarter),
  };
}

function screenToWorld(sx, sy, rect) {
  const center = worldToPixel(view.x, view.y);
  return pixelToWorld(
    center.x + (sx - rect.width / 2) / view.scale,
    center.y + (sy - rect.height / 2) / view.scale,
  );
}

function worldToScreen(x, y, rect) {
  const point = worldToPixel(x, y);
  const center = worldToPixel(view.x, view.y);
  return {
    sx: rect.width / 2 + (point.x - center.x) * view.scale,
    sy: rect.height / 2 + (point.y - center.y) * view.scale,
  };
}

function lookAt(x, y, z) {
  view.x = x;
  view.y = y;
  spot = { x, y, z: z || 0 };
  pickedVehicleId = null;
  const label = document.querySelector("#picked-spot");
  label.textContent = `选中 ${Math.round(x)}, ${Math.round(y)}, ${Math.round(z || 0)}`;
  drawMap();
}

function showVehicles() {
  const box = document.querySelector("#show-vehicles");
  return !box || box.checked;
}

function mapFitScale(rect) {
  const width = rect && rect.width >= 40 ? rect.width : 960;
  const height = rect && rect.height >= 40 ? rect.height : 640;
  return Math.min(width / MAP_PIXEL.width, height / MAP_PIXEL.height);
}

function tileKey(level, col, row) {
  return `${TILE_CDN}${level}/${col}_${row}.jpg`;
}

function loadTile(level, col, row, priority, centerCol, centerRow) {
  const direct = tileKey(level, col, row);
  const key = `${level}/${col}_${row}`;
  tileWanted.add(key);
  const cached = tileCache.get(direct);
  if (cached) return cached;
  if (tileQueued.has(key)) return null;
  const dist = (col - centerCol) ** 2 + (row - centerRow) ** 2;
  tileQueued.add(key);
  tileQueue.push({ level, col, row, priority: priority === "high" ? 0 : 1, dist, key, url: direct });
  pumpTiles();
  return null;
}

function pumpTiles() {
  tileQueue.sort((a, b) => a.priority - b.priority || a.dist - b.dist);
  while (tileActive < TILE_FETCHES && tileQueue.length) {
    const job = tileQueue.shift();
    tileQueued.delete(job.key);
    if (!tileWanted.has(job.key) || tileCache.has(job.url)) continue;
    tileActive += 1;
    const image = new Image();
    image.decoding = "async";
    image.fetchPriority = job.priority === 0 ? "high" : "low";
    const finish = () => {
      tileActive -= 1;
      if (image.naturalWidth && !document.querySelector("#view-map").hidden) requestMapDraw();
      pumpTiles();
    };
    image.onload = finish;
    image.onerror = () => {
      if (!image.dataset.fallback) {
        image.dataset.fallback = "1";
        image.src = `${MAP.root}${job.level}/${job.col}_${job.row}.jpg`;
        return;
      }
      tileCache.delete(job.url);
      finish();
    };
    image.src = job.url;
    tileCache.set(job.url, image);
  }
}

function trimTileCache() {
  if (tileCache.size <= 220) return;
  const keep = new Set();
  for (const key of tileWanted) {
    const [level, cell] = key.split("/");
    const [col, row] = cell.split("_");
    keep.add(tileKey(Number(level), Number(col), Number(row)));
  }
  for (const key of tileCache.keys()) {
    if (keep.has(key)) continue;
    tileCache.delete(key);
    if (tileCache.size <= 140) break;
  }
}

function paintTile(ctx, rect, center, level, col, row, image) {
  const levelScale = 2 ** (MAP.maxLevel - level);
  const originX = col * MAP.tileSize * levelScale;
  const originY = row * MAP.tileSize * levelScale;
  const dw = image.naturalWidth * levelScale * view.scale + 1;
  const dh = image.naturalHeight * levelScale * view.scale + 1;
  const dx = rect.width / 2 + (originX - center.x) * view.scale;
  const dy = rect.height / 2 + (originY - center.y) * view.scale;
  ctx.drawImage(image, dx, dy, dw, dh);
}

function tileSpan(level) {
  return MAP.tileSize * 2 ** (MAP.maxLevel - level);
}

function tileBox(level, left, top, right, bottom) {
  const span = tileSpan(level);
  const maxCol = Math.max(0, Math.ceil(MAP_PIXEL.width / span) - 1);
  const maxRow = Math.max(0, Math.ceil(MAP_PIXEL.height / span) - 1);
  return {
    span,
    c0: Math.max(0, Math.min(maxCol, Math.floor(left / span))),
    c1: Math.max(0, Math.min(maxCol, Math.floor(right / span))),
    r0: Math.max(0, Math.min(maxRow, Math.floor(top / span))),
    r1: Math.max(0, Math.min(maxRow, Math.floor(bottom / span))),
  };
}

function tileCount(box) {
  if (box.c1 < box.c0 || box.r1 < box.r0) return 0;
  return (box.c1 - box.c0 + 1) * (box.r1 - box.r0 + 1);
}

function levelForScale(scale, left, top, right, bottom) {
  const safe = scale > 0 ? scale : 0.001;
  let level = Math.round(MAP.maxLevel + Math.log2(safe / 0.28));
  level = Math.max(0, Math.min(MAP.maxLevel, level));
  while (level > 0 && tileCount(tileBox(level, left, top, right, bottom)) > 12) level -= 1;
  return level;
}

function requestTiles(level, box, priority) {
  const centerCol = (box.c0 + box.c1) / 2;
  const centerRow = (box.r0 + box.r1) / 2;
  for (let col = box.c0; col <= box.c1; col += 1) {
    for (let row = box.r0; row <= box.r1; row += 1) loadTile(level, col, row, priority, centerCol, centerRow);
  }
}

function readyTile(level, col, row) {
  const image = tileCache.get(tileKey(level, col, row));
  return image && image.complete && image.naturalWidth ? image : null;
}

function paintLevel(ctx, rect, center, level, box, onlyReady) {
  for (let col = box.c0; col <= box.c1; col += 1) {
    for (let row = box.r0; row <= box.r1; row += 1) {
      const image = readyTile(level, col, row);
      if (image) paintTile(ctx, rect, center, level, col, row, image);
      else if (!onlyReady) paintParent(ctx, rect, center, level, col, row);
    }
  }
}

function paintParent(ctx, rect, center, level, col, row) {
  let parentLevel = level;
  let parentCol = col;
  let parentRow = row;
  while (parentLevel > 0) {
    parentLevel -= 1;
    parentCol = Math.floor(parentCol / 2);
    parentRow = Math.floor(parentRow / 2);
    const image = readyTile(parentLevel, parentCol, parentRow);
    if (image) {
      paintTile(ctx, rect, center, parentLevel, parentCol, parentRow, image);
      return;
    }
  }
}

function prefetchOverview() {
  const center = worldToPixel(view.x, view.y);
  const span = tileSpan(11);
  tileWanted.add(`11/${Math.max(0, Math.floor(center.x / span))}_${Math.max(0, Math.floor(center.y / span))}`);
  loadTile(11, Math.max(0, Math.floor(center.x / span)), Math.max(0, Math.floor(center.y / span)), "high", 0, 0);
}
prefetchOverview();

let mapFrame = 0;

function requestMapDraw() {
  if (mapFrame) return;
  mapFrame = requestAnimationFrame(() => {
    mapFrame = 0;
    drawMap();
  });
}

function drawMap() {
  if (document.querySelector("#view-map").hidden) return;
  const rect = county.getBoundingClientRect();
  if (rect.width < 40 || rect.height < 40) return;
  const ratio = window.devicePixelRatio || 1;
  const width = Math.floor(rect.width * ratio);
  const height = Math.floor(rect.height * ratio);
  if (county.width !== width || county.height !== height) {
    county.width = width;
    county.height = height;
  }
  const ctx = county.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.fillStyle = COLOR.bg;
  ctx.fillRect(0, 0, rect.width, rect.height);
  ctx.imageSmoothingEnabled = !mapDrag;
  const center = worldToPixel(view.x, view.y);
  const left = center.x - rect.width / 2 / view.scale;
  const top = center.y - rect.height / 2 / view.scale;
  const right = center.x + rect.width / 2 / view.scale;
  const bottom = center.y + rect.height / 2 / view.scale;
  const level = levelForScale(view.scale, left, top, right, bottom);
  const pad = tileSpan(level) * 0.2;
  const box = tileBox(level, left - pad, top - pad, right + pad, bottom + pad);
  const parent = Math.max(0, level - 2);
  const base = Math.max(0, level - 5);
  tileWanted = new Set();
  requestTiles(base, tileBox(base, left, top, right, bottom), "high");
  if (parent !== base) requestTiles(parent, tileBox(parent, left, top, right, bottom), "high");
  if (level !== parent) requestTiles(level, box, "low");
  paintLevel(ctx, rect, center, level, box, false);
  paintLevel(ctx, rect, center, level, box, true);
  trimTileCache();
  ctx.font = COLOR.font;
  for (const player of (mapState && mapState.players) || []) {
    if (player.x == null) continue;
    const point = worldToScreen(player.x, player.y, rect);
    ctx.beginPath();
    ctx.fillStyle = player.dead ? COLOR.dead : COLOR.amber;
    ctx.arc(point.sx, point.sy, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = COLOR.ink;
    ctx.stroke();
    ctx.fillStyle = COLOR.ink;
    ctx.fillText(player.name, point.sx + 10, point.sy - 8);
  }
  if (spot) {
    const point = worldToScreen(spot.x, spot.y, rect);
    ctx.strokeStyle = COLOR.ink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(point.sx - 10, point.sy);
    ctx.lineTo(point.sx + 10, point.sy);
    ctx.moveTo(point.sx, point.sy - 10);
    ctx.lineTo(point.sx, point.sy + 10);
    ctx.stroke();
  }
  paintVehicles(ctx, rect);
}

function paintVehicles(ctx, rect) {
  const count = document.querySelector("#map-vehicle-count");
  if (!showVehicles()) {
    if (count) count.textContent = "车辆关着";
    return;
  }
  if (mapWide) {
    if (count) count.textContent = "缩近后显示车辆";
    return;
  }
  let shown = 0;
  for (const vehicle of (mapState && mapState.vehicles) || []) {
    if (vehicle.x == null) continue;
    const point = worldToScreen(vehicle.x, vehicle.y, rect);
    const radius = Math.max(7, Math.min(14, view.scale * 22));
    if (point.sx < -radius || point.sy < -radius || point.sx > rect.width + radius || point.sy > rect.height + radius) continue;
    shown += 1;
    const chosen = vehicle.id === pickedVehicleId;
    ctx.beginPath();
    ctx.fillStyle = chosen ? COLOR.ink : COLOR.vehicle;
    ctx.arc(point.sx, point.sy, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#071018";
    ctx.stroke();
    if (chosen || view.scale >= 0.8) {
      ctx.fillStyle = COLOR.ink;
      ctx.fillText(String(vehicle.id), point.sx + radius + 3, point.sy - radius);
    }
  }
  if (!count) return;
  const age = Number(mapState && mapState.vehicleAgeSec);
  const lag = Number.isFinite(age) && age >= 90 ? `，存档 ${Math.max(1, Math.round(age / 60))} 分钟前` : "";
  const loaded = (mapState && mapState.vehicles) || [];
  if (mapState && mapState.vehicleCapped) count.textContent = `先画出 ${shown} 辆${lag}`;
  else if (shown === 0 && loaded.length) count.textContent = `这屏没有画出来${lag}`;
  else count.textContent = `画面里 ${shown} 辆${lag}`;
}

function firstPlace() {
  const placed = ((mapState && mapState.players) || []).filter((player) => player.x != null);
  if (placed.length) return placed[0];
  const town = (mapState && mapState.towns && mapState.towns[0]) || { x: 11181, y: 9725, z: 0 };
  return town;
}

function ensureCounty() {
  if (document.querySelector("#view-map").hidden || countyReady) return;
  const place = firstPlace();
  countyReady = true;
  lookAt(place.x, place.y, place.z || 0);
}

let tunOn = false;

function paintTun(tun) {
  const button = document.querySelector("#tun");
  if (!button) return;
  const known = Boolean(tun && tun.ok);
  tunOn = known && Boolean(tun.enabled);
  button.disabled = !known;
  button.setAttribute("aria-checked", tunOn ? "true" : "false");
  button.title = known
    ? "打开后，从面板启动或重启游戏服可能连不上 Steam。用完关掉。"
    : ((tun && tun.error) || "读不到隧道开关");
}

function paintPower(data) {
  const running = Boolean(data.running) && !data.failed;
  const start = document.querySelector("#start");
  const restart = document.querySelector("#restart");
  const stop = document.querySelector("#stop");
  const save = document.querySelector("#save");
  start.disabled = running;
  restart.disabled = !running;
  stop.disabled = !running;
  save.disabled = !running;
  start.classList.toggle("primary", !running);
  start.classList.toggle("quiet", running);
  stop.classList.toggle("danger", running);
  stop.classList.toggle("quiet", !running);
}

function playerCaption(player) {
  const character = player.name || "";
  const account = player.account || "";
  if (character && account && character !== account) return `${character} · ${account}`;
  return character || account || "未命名";
}

function fillMapSelect(id, players, placeholder) {
  const select = document.querySelector(id);
  if (!select) return;
  const current = select.value;
  select.replaceChildren();
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = placeholder;
  select.append(blank);
  for (const player of players) {
    const option = document.createElement("option");
    option.value = player.account || player.name || "";
    option.dataset.character = player.name || option.value;
    option.textContent = playerCaption(player);
    select.append(option);
  }
  if ([...select.options].some((option) => option.value === current)) select.value = current;
}

function selectedCharacter(id) {
  const select = document.querySelector(id);
  const option = select && select.selectedOptions && select.selectedOptions[0];
  if (!option || !option.value) return "";
  return option.dataset.character || option.textContent;
}

function paintMapActions() {
  const who = selectedCharacter("#map-player");
  const target = selectedCharacter("#map-target");
  const teleport = document.querySelector("#map-teleport");
  const horde = document.querySelector("#map-horde");
  if (who && target) teleport.textContent = `把 ${who} 传到 ${target} 身边`;
  else if (who) teleport.textContent = `传送 ${who}`;
  else teleport.textContent = "传送过去";
  horde.textContent = who ? `${who} 身边尸潮` : "身边尸潮";
}

function focusPlayer(player) {
  mapFocusName = player.name;
  const select = document.querySelector("#map-player");
  const account = player.account || player.name || "";
  if ([...select.options].some((option) => option.value === account)) select.value = account;
  paintMapActions();
  for (const button of document.querySelectorAll("#map-switch button")) {
    button.classList.toggle("is-on", button.dataset.name === player.name);
  }
  if (player.x == null) {
    note("这个人还没有存档坐标", "error");
    return;
  }
  view.scale = Math.max(view.scale, 0.45);
  lookAt(player.x, player.y, player.z || 0);
  const x = Math.round(player.x);
  const y = Math.round(player.y);
  const z = Math.round(player.z || 0);
  document.querySelector("#picked-spot").textContent = `${playerCaption(player)} 上次在 ${x}, ${y}, ${z}`;
}

function renderMapSwitch(data) {
  const box = document.querySelector("#map-switch");
  const online = (data.players || []).filter((player) => player.online);
  fillMapSelect("#map-player", online, "选一个在线玩家");
  fillMapSelect("#map-target", online, "另一名在线玩家");
  paintMapActions();
  box.replaceChildren();
  if (!online.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = data.error || "现在没有人在线";
    box.append(empty);
    return;
  }
  for (const player of online) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "quiet";
    button.dataset.name = player.name;
    if (player.name === mapFocusName) button.classList.add("is-on");
    const title = document.createElement("strong");
    title.textContent = playerCaption(player);
    const meta = document.createElement("span");
    const where = player.x == null ? "还没有坐标" : `${Math.round(player.x)}, ${Math.round(player.y)}`;
    meta.textContent = player.dead ? `${where} · 已死亡` : where;
    button.append(title, meta);
    button.addEventListener("click", () => focusPlayer(player));
    box.append(button);
  }
}

let mapWide = false;

function mapQuery() {
  const rect = county.getBoundingClientRect();
  const width = rect.width >= 40 ? rect.width : 960;
  const height = rect.height >= 40 ? rect.height : 640;
  const box = { width, height };
  const corners = [screenToWorld(0, 0, box), screenToWorld(width, 0, box), screenToWorld(0, height, box), screenToWorld(width, height, box)];
  const xs = corners.map((point) => point.x);
  const ys = corners.map((point) => point.y);
  const pad = 40;
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);
  mapWide = spanX > 2400 || spanY > 2400;
  const params = new URLSearchParams({
    minx: String(Math.min(...xs) - pad),
    maxx: String(Math.max(...xs) + pad),
    miny: String(Math.min(...ys) - pad),
    maxy: String(Math.max(...ys) + pad),
    vehicles: showVehicles() && !mapWide ? "1" : "0",
  });
  return `/api/map?${params}`;
}

function scheduleVehicles() {
  window.clearTimeout(vehicleTimer);
  vehicleTimer = window.setTimeout(refreshMap, 400);
}

async function refreshMap() {
  try {
    const data = await request(mapQuery());
    mapState = data;
    document.querySelector("#map-note").textContent = data.error || data.note || "";
    renderMapSwitch(data);
    ensureCounty();
    if (!document.querySelector("#view-map").hidden) drawMap();
    else {
      const count = document.querySelector("#map-vehicle-count");
      if (!showVehicles()) count.textContent = "车辆关着";
      else if (mapWide) count.textContent = "缩近后显示车辆";
      else count.textContent = `${(data.vehicles || []).length} 辆车`;
    }
  } catch (error) {
    if (error.message !== "先登录") document.querySelector("#map-note").textContent = error.message;
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.hidden = true;
  try {
    await request("/api/login", {
      method: "POST",
      body: JSON.stringify({ password: document.querySelector("#password").value }),
    });
    showApp();
  } catch (error) {
    loginError.hidden = false;
    loginError.textContent = error.message;
  }
});

document.querySelector("#logout").addEventListener("click", async () => {
  await request("/api/logout", { method: "POST", body: "{}" });
  showLogin("");
});

const passwordBox = document.querySelector("#password-box");
document.querySelector("#panel-password").addEventListener("click", () => {
  document.querySelector("#password-form").reset();
  passwordBox.hidden = false;
  document.querySelector("#password-current").focus();
});
document.querySelector("#password-cancel").addEventListener("click", () => {
  passwordBox.hidden = true;
});
passwordBox.addEventListener("click", (event) => {
  if (event.target === passwordBox) passwordBox.hidden = true;
});
document.querySelector("#password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button[type='submit']");
  try {
    await busy(button, "保存中…", () => request("/api/password", {
      method: "POST",
      body: JSON.stringify({
        current: document.querySelector("#password-current").value,
        password: document.querySelector("#password-next").value,
        again: document.querySelector("#password-again").value,
      }),
    }));
    passwordBox.hidden = true;
    event.currentTarget.reset();
    toast("面板密码", "已更换，下次登录用新密码");
  } catch (error) {
    toast("没有完成", error.message, "error");
  }
});

function power(action, text, opts) {
  ask(text, () => request("/api/power", {
    method: "POST",
    body: JSON.stringify({ action }),
  }).then(() => {
    note(action === "start" ? "已启动" : action === "stop" ? "已关闭" : "已重启", "ok");
    refresh();
  }), opts);
}

document.querySelector("#start").addEventListener("click", () => power(
  "start",
  tunOn ? "隧道还开着，游戏服可能连不上 Steam。仍要启动服务器？" : "启动服务器？",
  { confirmLabel: "确认启动", danger: Boolean(tunOn) },
));
document.querySelector("#stop").addEventListener("click", () => power(
  "stop",
  "关闭服务器？会先存档，里面的人会被断开。",
  { confirmLabel: "确认关闭", danger: true },
));
document.querySelector("#restart").addEventListener("click", () => power(
  "restart",
  tunOn ? "隧道还开着，游戏服可能连不上 Steam。仍要重启服务器？会先存档，里面的人会被断开。" : "重启服务器？会先存档，里面的人会被断开。",
  { confirmLabel: "确认重启", danger: true },
));

document.querySelector("#tun").addEventListener("click", () => {
  const enable = !tunOn;
  const text = enable
    ? "打开隧道？mihomo 会重载。打开期间从面板启动或重启游戏服可能连不上 Steam，用完要关掉。游戏服这次不会动。"
    : "关掉隧道？mihomo 会重载。游戏服这次不会动。";
  ask(text, () => request("/api/tun", {
    method: "POST",
    body: JSON.stringify({ enabled: enable }),
  }).then(() => {
    note(enable ? "隧道已打开" : "隧道已关掉", "ok");
    refresh();
  }), {
    confirmLabel: enable ? "确认打开隧道" : "确认关掉隧道",
    danger: enable,
  });
});

document.querySelector("#save").addEventListener("click", () => {
  ask("先存档，再把整个存档目录复制到 Zomboid/backups？不会停服，也不会恢复。", () => request("/api/backup", {
    method: "POST",
    body: "{}",
  }).then((data) => {
    note(data.name ? `已存档并备份 ${data.name}` : "已存档并备份", "ok");
    if (!document.querySelector("#view-files").hidden) loadFiles();
  }), { confirmLabel: "确认备份" });
});

document.querySelector("#message-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.querySelector("#message");
  const button = document.querySelector("#message-form button[type='submit']");
  try {
    await busy(button, "发送中…", () => request("/api/message", {
      method: "POST",
      body: JSON.stringify({ text: input.value }),
    }));
    input.value = "";
    note("已发送", "ok");
  } catch (error) {
    note(error.message, "error");
  }
});

document.querySelector("#confirm-no").addEventListener("click", closeAsk);
document.querySelector("#confirm-yes").addEventListener("click", async () => {
  const action = pending;
  if (!action) return;
  const button = document.querySelector("#confirm-yes");
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "执行中…";
  try {
    await action();
    closeAsk();
  } catch (error) {
    closeAsk();
    note(plainServiceError(error.message), "error");
  } finally {
    button.disabled = false;
    if (!confirmBox.hidden) button.textContent = label;
  }
});

document.querySelector("#map-act").addEventListener("submit", (event) => event.preventDefault());

document.querySelector("#show-vehicles").addEventListener("change", () => {
  refreshMap();
});

document.querySelector("#map-fit").addEventListener("click", () => {
  const place = firstPlace();
  view.scale = 0.45;
  lookAt(place.x, place.y, place.z || 0);
});

document.querySelector("#map-all").addEventListener("click", () => {
  const rect = county.getBoundingClientRect();
  view.scale = mapFitScale(rect);
  const middle = pixelToWorld(MAP_PIXEL.width / 2, MAP_PIXEL.height / 2);
  view.x = middle.x;
  view.y = middle.y;
  drawMap();
  scheduleVehicles();
});

function mapPlayerName() {
  return document.querySelector("#map-player").value.trim();
}

function requireSpot() {
  if (spot) return `${Math.round(spot.x)},${Math.round(spot.y)},${Math.round(spot.z || 0)}`;
  note("先在地图上点一块地", "error");
  return "";
}

document.querySelector("#map-player").addEventListener("change", () => {
  const name = mapPlayerName();
  const player = ((mapState && mapState.players) || []).find((item) => item.account === name || item.name === name);
  if (player) focusPlayer(player);
  else paintMapActions();
  const menu = document.querySelector("#map-menu");
  if (menu && !menu.hidden && menu.querySelector(".map-menu-search")) paintMapMenu();
});
document.querySelector("#map-target").addEventListener("change", paintMapActions);

document.querySelector("#map-teleport").addEventListener("click", () => {
  const username = mapPlayerName();
  const target = document.querySelector("#map-target").value.trim();
  if (!username || !target) {
    note("写上被传送的人，和另一名在线玩家。这台服务器不能把人传到点中的格子。", "error");
    return;
  }
  if (username === target) {
    note("要写成两名不同的在线玩家", "error");
    return;
  }
  runCommand("teleportplayer", { username, target }, true, "传到这名玩家身边");
});

const MENU_ROW = 34;
const MENU_CATEGORY_LABEL = new Map(ITEM_CATEGORIES.map((row) => [row[0], row[1]]));
MENU_CATEGORY_LABEL.set("vehicle", "车辆");
let mapMenuCat = "Tool";
let mapMenuRowsCache = [];
let mapMenuScrollReset = false;

function giveSupply(item, count, label) {
  const username = mapPlayerName();
  if (!username) {
    note("先在下面选一个在线玩家。物资进他的背包，不会掉在地上。", "error");
    return;
  }
  runCommand("additem", { username, item, count: String(count) }, false, `给 ${label}`);
}

function spawnVehicle(script) {
  const where = requireSpot();
  if (!where || !script) return;
  document.querySelector("#map-vehicle-id").value = script;
  runCommand("addvehicle", { script, where }, true, `在这里生成 ${script}`);
}

document.querySelector("#map-vehicle").addEventListener("click", () => {
  spawnVehicle(document.querySelector("#map-vehicle-id").value.trim());
});

document.querySelector("#map-horde").addEventListener("click", () => {
  const username = mapPlayerName();
  const count = document.querySelector("#map-horde-count").value.trim();
  if (!username) {
    note("先填写玩家。尸潮出现在这人身边", "error");
    return;
  }
  runCommand("createhorde", { username, count }, true, "在这人身边生成尸潮");
});

function mapMenuGroups() {
  const counts = new Map();
  for (const item of ITEM_CATALOG) counts.set(item[2], (counts.get(item[2]) || 0) + 1);
  const groups = ITEM_CATEGORIES
    .filter((row) => counts.get(row[0]))
    .map((row) => ({ id: row[0], label: row[1], count: counts.get(row[0]) }));
  groups.sort((a, b) => a.label.localeCompare(b.label, "zh"));
  groups.unshift({ id: "vehicle", label: "车辆", count: VEHICLE_CATALOG.length });
  return groups;
}

function mapMenuCount() {
  const value = Number(document.querySelector("#map-menu .map-menu-count")?.value);
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : 0;
}

function mapMenuRows(query) {
  const text = query.trim().toLowerCase();
  if (text) {
    const rows = [];
    for (const item of ITEM_CATALOG) {
      if (item[0].toLowerCase().includes(text) || item[1].toLowerCase().includes(text)) {
        rows.push({ kind: "item", id: item[0], name: item[1], cat: item[2] });
      }
    }
    for (const vehicle of VEHICLE_CATALOG) {
      if (vehicle[0].toLowerCase().includes(text) || vehicle[1].toLowerCase().includes(text)) {
        rows.push({ kind: "vehicle", id: vehicle[0], name: vehicle[1], cat: "vehicle" });
      }
    }
    return rows;
  }
  if (mapMenuCat === "vehicle") {
    return VEHICLE_CATALOG.map((vehicle) => ({ kind: "vehicle", id: vehicle[0], name: vehicle[1], cat: "vehicle" }));
  }
  return ITEM_CATALOG
    .filter((item) => item[2] === mapMenuCat)
    .map((item) => ({ kind: "item", id: item[0], name: item[1], cat: item[2] }));
}

function paintMapMenu() {
  const menu = document.querySelector("#map-menu");
  const who = selectedCharacter("#map-player");
  const where = spot ? `${Math.round(spot.x)}, ${Math.round(spot.y)}, ${Math.round(spot.z || 0)}` : "还没选地";
  const query = menu.querySelector(".map-menu-search").value;
  const searching = Boolean(query.trim());
  const groups = mapMenuGroups();
  if (!searching && !groups.some((group) => group.id === mapMenuCat)) mapMenuCat = groups[0].id;
  mapMenuRowsCache = mapMenuRows(query);
  menu.querySelector(".map-menu-where").textContent = where;
  menu.querySelector(".map-menu-who").textContent = who
    ? `物资发给 ${who} 的背包${searching ? ` · 找到 ${mapMenuRowsCache.length}` : ` · 原版 ${ITEM_CATALOG.length} 件`}`
    : "物资要先在下面选一个在线玩家";
  const cats = menu.querySelector(".map-menu-cats");
  cats.replaceChildren();
  for (const group of groups) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "quiet";
    button.textContent = group.label;
    button.title = `${group.label} · ${group.count}`;
    button.classList.toggle("is-on", !searching && group.id === mapMenuCat);
    button.addEventListener("click", () => {
      mapMenuCat = group.id;
      menu.querySelector(".map-menu-search").value = "";
      mapMenuScrollReset = true;
      paintMapMenu();
    });
    cats.append(button);
  }
  const list = menu.querySelector(".map-menu-list");
  if (mapMenuScrollReset) {
    list.scrollTop = 0;
    mapMenuScrollReset = false;
  }
  renderMenuWindow();
}

function renderMenuWindow() {
  const menu = document.querySelector("#map-menu");
  const list = menu.querySelector(".map-menu-list");
  const spacer = list.querySelector(".map-menu-spacer");
  const account = mapPlayerName();
  const count = mapMenuCount() || 1;
  const searching = Boolean(menu.querySelector(".map-menu-search").value.trim());
  spacer.replaceChildren();
  if (!mapMenuRowsCache.length) {
    spacer.style.height = "auto";
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "没有这项";
    spacer.append(empty);
    return;
  }
  spacer.style.height = `${mapMenuRowsCache.length * MENU_ROW}px`;
  const start = Math.max(0, Math.floor(list.scrollTop / MENU_ROW) - 6);
  const visible = Math.ceil((list.clientHeight || 420) / MENU_ROW) + 12;
  for (let index = start; index < Math.min(mapMenuRowsCache.length, start + visible); index += 1) {
    const row = mapMenuRowsCache[index];
    const button = document.createElement("button");
    button.type = "button";
    button.className = "map-menu-row";
    button.style.top = `${index * MENU_ROW}px`;
    const name = document.createElement("strong");
    name.textContent = row.name;
    const meta = document.createElement("span");
    const shortId = row.id.includes(".") ? row.id.slice(row.id.indexOf(".") + 1) : row.id;
    const catLabel = MENU_CATEGORY_LABEL.get(row.cat) || row.cat;
    meta.textContent = row.kind === "vehicle"
      ? (searching ? `${catLabel} · 这块地` : "这块地")
      : (searching ? `${catLabel} · ${shortId}` : shortId);
    meta.title = row.id;
    button.title = row.kind === "vehicle" ? `在这块地生成 ${row.name}` : `发给背包 ×${count} · ${row.id}`;
    button.append(name, meta);
    button.addEventListener("click", () => {
      if (row.kind === "vehicle") {
        spawnVehicle(row.id);
        return;
      }
      const amount = mapMenuCount();
      if (!amount) {
        note("数量要在 1 到 100", "error");
        return;
      }
      giveSupply(row.id, amount, row.name);
    });
    if (row.kind !== "vehicle" && !account) button.disabled = true;
    spacer.append(button);
  }
}

function openMapMenu(clientX, clientY) {
  const menu = document.querySelector("#map-menu");
  if (!menu.querySelector(".map-menu-search")) {
    const head = document.createElement("div");
    head.className = "map-menu-head";
    const where = document.createElement("strong");
    where.className = "map-menu-where";
    const who = document.createElement("span");
    who.className = "map-menu-who";
    head.append(where, who);
    const tools = document.createElement("div");
    tools.className = "map-menu-tools";
    const search = document.createElement("input");
    search.className = "map-menu-search";
    search.type = "search";
    search.placeholder = "搜索全部物品和车辆";
    search.addEventListener("input", () => {
      mapMenuScrollReset = true;
      paintMapMenu();
    });
    const countLabel = document.createElement("span");
    countLabel.className = "dock-label";
    countLabel.textContent = "数量";
    const count = document.createElement("input");
    count.className = "map-menu-count";
    count.type = "number";
    count.min = "1";
    count.max = "100";
    count.value = "1";
    count.title = "发给背包的数量，1 到 100";
    tools.append(search, countLabel, count);
    const body = document.createElement("div");
    body.className = "map-menu-body";
    const cats = document.createElement("div");
    cats.className = "map-menu-cats";
    const list = document.createElement("div");
    list.className = "map-menu-list";
    const spacer = document.createElement("div");
    spacer.className = "map-menu-spacer";
    list.append(spacer);
    list.addEventListener("scroll", renderMenuWindow);
    body.append(cats, list);
    const foot = document.createElement("div");
    foot.className = "map-menu-foot";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "quiet";
    copy.textContent = "复制坐标";
    copy.addEventListener("click", async () => {
      const coords = requireSpot();
      if (!coords) return;
      menu.hidden = true;
      try {
        await navigator.clipboard.writeText(coords);
        note(`坐标 ${coords}`);
      } catch (error) {
        note(coords);
      }
    });
    const horde = document.createElement("button");
    horde.type = "button";
    horde.className = "quiet danger";
    horde.textContent = "在这块地放尸潮";
    horde.addEventListener("click", () => {
      const coords = requireSpot();
      if (!coords) return;
      menu.hidden = true;
      const count = document.querySelector("#map-horde-count").value.trim() || "20";
      runCommand("createhorde2", { coords, count, radius: "6" }, true, "在这块地上生成尸潮");
    });
    foot.append(copy, horde);
    menu.append(head, tools, body, foot);
  }
  menu.querySelector(".map-menu-search").value = "";
  mapMenuScrollReset = true;
  menu.hidden = false;
  paintMapMenu();
  const pad = 8;
  let left = clientX;
  let top = clientY;
  if (left + menu.offsetWidth > window.innerWidth - pad) left = window.innerWidth - menu.offsetWidth - pad;
  if (top + menu.offsetHeight > window.innerHeight - pad) top = window.innerHeight - menu.offsetHeight - pad;
  menu.style.left = `${Math.max(pad, left)}px`;
  menu.style.top = `${Math.max(pad, top)}px`;
  menu.querySelector(".map-menu-search").focus();
}

county.addEventListener("contextmenu", (event) => {
  event.preventDefault();
  const rect = county.getBoundingClientRect();
  const world = screenToWorld(event.clientX - rect.left, event.clientY - rect.top, rect);
  spot = { x: world.x, y: world.y, z: 0 };
  pickedVehicleId = 0;
  const where = `${Math.round(world.x)}, ${Math.round(world.y)}, 0`;
  document.querySelector("#picked-spot").textContent = `选中 ${where}`;
  drawMap();
  openMapMenu(event.clientX, event.clientY);
});
document.addEventListener("pointerdown", (event) => {
  const menu = document.querySelector("#map-menu");
  if (menu && !menu.hidden && !menu.contains(event.target)) menu.hidden = true;
});
document.addEventListener("keydown", (event) => {
  const menu = document.querySelector("#map-menu");
  if (event.key === "Escape" && menu && !menu.hidden) menu.hidden = true;
});
county.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  mapDrag = { x: event.clientX, y: event.clientY, ox: view.x, oy: view.y, moved: false };
  county.setPointerCapture(event.pointerId);
});
county.addEventListener("pointermove", (event) => {
  if (!mapDrag) return;
  const dx = event.clientX - mapDrag.x;
  const dy = event.clientY - mapDrag.y;
  if (Math.hypot(dx, dy) > 4) mapDrag.moved = true;
  const center = worldToPixel(mapDrag.ox, mapDrag.oy);
  const moved = pixelToWorld(center.x - dx / view.scale, center.y - dy / view.scale);
  view.x = moved.x;
  view.y = moved.y;
  requestMapDraw();
});
function vehicleAt(sx, sy, rect) {
  if (!showVehicles()) return null;
  let best = null;
  let bestDistance = 16;
  for (const vehicle of (mapState && mapState.vehicles) || []) {
    if (vehicle.x == null) continue;
    const point = worldToScreen(vehicle.x, vehicle.y, rect);
    const distance = Math.hypot(point.sx - sx, point.sy - sy);
    if (distance < bestDistance) {
      best = vehicle;
      bestDistance = distance;
    }
  }
  return best;
}

function playerAt(sx, sy, rect) {
  let best = null;
  let bestDistance = 18;
  for (const player of (mapState && mapState.players) || []) {
    if (player.x == null) continue;
    const point = worldToScreen(player.x, player.y, rect);
    const distance = Math.hypot(point.sx - sx, point.sy - sy);
    if (distance < bestDistance) {
      best = player;
      bestDistance = distance;
    }
  }
  return best;
}

county.addEventListener("pointerup", (event) => {
  const dragged = mapDrag && mapDrag.moved;
  mapDrag = null;
  const rect = county.getBoundingClientRect();
  if (dragged) {
    scheduleVehicles();
    return;
  }
  const localX = event.clientX - rect.left;
  const localY = event.clientY - rect.top;
  const player = playerAt(localX, localY, rect);
  if (player) {
    focusPlayer(player);
    return;
  }
  const vehicle = vehicleAt(localX, localY, rect);
  if (vehicle) {
    spot = { x: vehicle.x, y: vehicle.y, z: 0 };
    pickedVehicleId = vehicle.id;
    document.querySelector("#picked-spot").textContent = `车辆 ${vehicle.id} · ${Math.round(vehicle.x)}, ${Math.round(vehicle.y)}, 0`;
    drawMap();
    return;
  }
  const world = screenToWorld(localX, localY, rect);
  lookAt(world.x, world.y, 0);
});
county.addEventListener("wheel", (event) => {
  event.preventDefault();
  const rect = county.getBoundingClientRect();
  const before = screenToWorld(event.clientX - rect.left, event.clientY - rect.top, rect);
  const next = view.scale * (event.deltaY < 0 ? 1.1 : 0.91);
  view.scale = Math.min(16, Math.max(mapFitScale(rect), next));
  const after = screenToWorld(event.clientX - rect.left, event.clientY - rect.top, rect);
  view.x += before.x - after.x;
  view.y += before.y - after.y;
  requestMapDraw();
  scheduleVehicles();
}, { passive: false });
let sandboxFields = [];
const SANDBOX_GROUPS = {
  "": "开局",
  ZombieLore: "僵尸习性",
  ZombieConfig: "僵尸数量",
  MultiplierConfig: "倍率",
  Map: "地图",
  Basement: "地下室",
};

function sandboxGroup(name) {
  return SANDBOX_GROUPS[name] || name || "开局";
}

function optionCaption(option) {
  const translated = translateLabel(option.label).trim();
  if (!translated || translated === option.value) return option.value;
  return translated;
}

function markSandboxDirty(input) {
  const wrap = input.closest("label");
  if (!wrap) return;
  const current = input.type === "checkbox" ? String(input.checked) : input.value;
  wrap.classList.toggle("is-dirty", current !== input.dataset.original);
}

function renderSandbox() {
  const form = document.querySelector("#sandbox-form");
  const query = document.querySelector("#sandbox-search").value.trim().toLowerCase();
  form.replaceChildren();
  const groups = new Map();
  for (const field of sandboxFields) {
    if (field.name === "VERSION") continue;
    const haystack = [field.path, fieldZh(field.name), fieldTip(field.name), field.comment, translateLabel(field.comment), ...(field.options || []).map((item) => `${item.label} ${translateLabel(item.label)}`)].join(" ").toLowerCase();
    if (query && !haystack.includes(query)) continue;
    const key = field.group || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(field);
  }
  if (!groups.size) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = sandboxFields.length ? "没有匹配的沙盒项" : "还没有读到沙盒";
    form.append(empty);
    return;
  }
  for (const [key, fields] of groups) {
    const section = document.createElement("section");
    section.className = "sandbox-group";
    const title = document.createElement("h3");
    title.textContent = `${sandboxGroup(key)} · ${fields.length}`;
    const grid = document.createElement("div");
    grid.className = "sandbox-fields";
    for (const field of fields) grid.append(sandboxControl(field));
    section.append(title, grid);
    form.append(section);
  }
}

function sandboxControl(field) {
  const wrap = document.createElement("label");
  if (field.kind === "bool") wrap.classList.add("is-bool");
  const copy = document.createElement("span");
  copy.className = "sandbox-copy";
  const caption = document.createElement("span");
  caption.className = "sandbox-name";
  caption.textContent = fieldZh(field.name);
  copy.append(caption);
  if (field.comment || fieldTip(field.name)) {
    const hint = document.createElement("span");
    hint.className = "hint";
    const translated = fieldTip(field.name) || translateLabel(field.comment);
    const leftover = translated.replace(/[0-9.\-=,%()（）\s\u4e00-\u9fff:：]/g, "");
    hint.textContent = leftover.length > 18 ? "" : translated;
    if (hint.textContent) copy.append(hint);
  }
  wrap.append(copy);
  const original = String(field.value);
  let input;
  if (field.kind === "bool") {
    input = document.createElement("input");
    input.type = "checkbox";
    input.checked = field.value === true;
    input.dataset.original = field.value ? "true" : "false";
  } else if (field.options && field.options.length) {
    input = document.createElement("select");
    for (const option of field.options) {
      const item = document.createElement("option");
      item.value = option.value;
      item.textContent = optionCaption(option);
      input.append(item);
    }
    input.value = original;
    if (input.value !== original) {
      const extra = document.createElement("option");
      extra.value = original;
      extra.textContent = original;
      input.append(extra);
      input.value = original;
    }
    input.dataset.original = original;
  } else {
    input = document.createElement("input");
    input.type = field.kind === "string" ? "text" : "number";
    if (field.kind === "float") input.step = "0.01";
    input.value = original;
    input.dataset.original = original;
  }
  input.dataset.path = field.path;
  input.addEventListener("input", () => markSandboxDirty(input));
  input.addEventListener("change", () => markSandboxDirty(input));
  wrap.append(input);
  return wrap;
}

async function loadSandbox() {
  try {
    const data = await request("/api/sandbox");
    sandboxFields = data.fields || [];
    document.querySelector("#sandbox-note").textContent = data.error || data.note || "";
    renderSandbox();
  } catch (error) {
    if (error.message !== "先登录") document.querySelector("#sandbox-note").textContent = error.message;
  }
}

document.querySelector("#sandbox-search").addEventListener("input", renderSandbox);
document.querySelector("#sandbox-form").addEventListener("submit", (event) => event.preventDefault());
document.querySelector("#sandbox-save").addEventListener("click", () => {
  const values = {};
  for (const input of document.querySelectorAll("#sandbox-form [data-path]")) {
    const current = input.type === "checkbox" ? String(input.checked) : input.value;
    if (current !== input.dataset.original) values[input.dataset.path] = current;
  }
  const paths = Object.keys(values);
  if (!paths.length) {
    note("沙盒没有改动", "error");
    return;
  }
  ask(`写入 ${paths.length} 项沙盒？要重启游戏服才生效，这次不会重启。`, () => request("/api/sandbox", {
    method: "POST",
    body: JSON.stringify({ values }),
  }).then((data) => {
    note(data.changed && data.changed.length ? `已写入 ${data.changed.length} 项，重启游戏服后生效` : "沙盒没有改动", "ok");
    loadSandbox();
  }), { confirmLabel: "确认写入" });
});

document.querySelector("#weather-rain").addEventListener("click", () => {
  runCommand("startrain", { intensity: document.querySelector("#rain-intensity").value.trim() }, true, "开始下雨");
});
document.querySelector("#weather-stop-rain").addEventListener("click", () => {
  runCommand("stoprain", {}, true, "停止下雨");
});
document.querySelector("#weather-storm").addEventListener("click", () => {
  runCommand("startstorm", { hours: document.querySelector("#storm-hours").value.trim() }, true, "开始暴风雨");
});
document.querySelector("#weather-stop").addEventListener("click", () => {
  runCommand("stopweather", {}, true, "停止天气");
});
document.querySelector("#event-chopper").addEventListener("click", () => {
  runCommand("chopper", {}, false, "直升机");
});
document.querySelector("#event-gunshot").addEventListener("click", () => {
  runCommand("gunshot", {}, false, "枪声");
});
document.querySelector("#event-lightning").addEventListener("click", () => {
  const username = document.querySelector("#event-player").value.trim();
  if (!username) {
    toast("先填一下", "闪电要写一名在线玩家", "error");
    return;
  }
  runCommand("lightning", { username }, false, "闪电");
});
document.querySelector("#event-thunder").addEventListener("click", () => {
  const username = document.querySelector("#event-player").value.trim();
  if (!username) {
    toast("先填一下", "雷声要写一名在线玩家", "error");
    return;
  }
  runCommand("thunder", { username }, false, "雷声");
});
document.querySelector("#event-zombies").addEventListener("click", () => {
  runCommand("removezombies", {}, true, "清除僵尸");
});

async function loadFiles() {
  try {
    const data = await request("/api/files");
    document.querySelector("#files-note").textContent = data.note || "";
    replaceList("#file-list", data.files || [], "没有读到文件", (row) => {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = row.exists ? `${row.label} · ${row.kind}` : `${row.label} · 没有`;
      const value = document.createElement("span");
      value.textContent = [row.name, row.mtime].filter(Boolean).join(" · ");
      item.append(label, value);
      return item;
    });
    replaceList("#backup-list", data.backups || [], "还没有备份", (name) => {
      const item = document.createElement("li");
      item.textContent = name;
      return item;
    });
  } catch (error) {
    if (error.message !== "先登录") document.querySelector("#files-note").textContent = error.message;
  }
}

function showWorkshopNote(text, failed) {
  const note = document.querySelector("#workshop-note");
  note.hidden = !text;
  note.textContent = text || "";
  note.classList.toggle("warn", Boolean(failed));
}

function showWorkshop(item) {
  const card = document.querySelector("#workshop-card");
  card.hidden = false;
  card.dataset.id = item.id;
  card.dataset.blocked = item.blocked ? "1" : "";
  card.classList.toggle("has-preview", Boolean(item.preview));
  card.dataset.bytes = String(item.bytes || 0);
  card.dataset.title = item.title || item.id;
  const image = document.querySelector("#workshop-preview");
  image.hidden = !item.preview;
  image.src = item.preview || "";
  image.alt = item.title || item.id;
  document.querySelector("#workshop-title").textContent = item.title || item.id;
  const size = item.bytes ? formatBytes(item.bytes) : "大小未知";
  const state = item.blocked ? "不再启用" : (item.installed ? "已经在下面的名单里" : "还没有这份文件");
  document.querySelector("#workshop-meta").textContent = `${size} · ${state}`;
  showWorkshopNote(item.installed ? "在下面打开开关。重启游戏服后才会进到正在跑的这一局。" : "");
  const download = document.querySelector("#workshop-download");
  download.hidden = Boolean(item.blocked);
  download.textContent = item.installed ? "核对更新" : "下载";
  paintWorkshopCardJob();
}

let workshopJob = { items: [] };

function paintWorkshopCardJob() {
  const card = document.querySelector("#workshop-card");
  const download = document.querySelector("#workshop-download");
  const cancel = document.querySelector("#workshop-cancel");
  const bar = document.querySelector("#workshop-bar");
  if (!card || !download || !cancel || !bar) return;
  const match = (workshopJob.items || []).filter((item) => item.id === card.dataset.id).pop();
  const active = Boolean(match && (match.state === "queued" || match.state === "running"));
  const failed = Boolean(match && match.state === "error");
  download.hidden = card.dataset.blocked === "1" || active;
  cancel.hidden = !active;
  const showBar = active && match.bytes && match.received;
  bar.hidden = !showBar;
  if (showBar) bar.querySelector("i").style.width = `${Math.min(99, Math.round(match.received / match.bytes * 100))}%`;
  if (active || failed) {
    card.dataset.progress = "1";
    showWorkshopNote(workshopLine(match), failed);
  } else if (card.dataset.progress === "1") {
    card.dataset.progress = "";
    showWorkshopNote("");
  }
}

function workshopLine(item) {
  if (item.state === "queued") return item.message || "排队";
  if (item.state === "running") {
    if (item.received) {
      const done = formatBytes(item.received);
      if (!item.bytes) return done;
      const percent = Math.min(99, Math.round(item.received / item.bytes * 100));
      return `${done} / ${formatBytes(item.bytes)} · ${percent}%`;
    }
    if (item.message && item.message !== "正在下载") return item.message;
    return `正在连接 Steam${item.elapsed ? ` · ${item.elapsed} 秒` : ""}`;
  }
  if (item.state === "done") return "已放进服务器，在下面打开开关";
  if (item.state === "cancelled") return "已取消";
  return item.error || "没有完成";
}

function paintWorkshopQueue(job) {
  const list = document.querySelector("#workshop-queue");
  if (!list) return;
  workshopJob = job || { items: [] };
  const items = workshopJob.items || [];
  const live = new Set(items.filter((item) => item.state === "queued" || item.state === "running").map((item) => item.id));
  const finished = [...workshopLive].some((id) => !items.some((item) => item.id === id));
  workshopLive = live;
  const card = document.querySelector("#workshop-card");
  const cardId = card && !card.hidden ? card.dataset.id : "";
  const rest = items.filter((item) => item.id !== cardId);
  list.replaceChildren();
  list.hidden = rest.length === 0;
  rest.forEach((item) => {
    const row = document.createElement("li");
    row.className = item.state === "running" || item.state === "queued" ? "running" : (item.state === "error" ? "failed" : "");
    const copy = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = item.title || item.id;
    const detail = document.createElement("span");
    detail.textContent = workshopLine(item);
    copy.append(title, detail);
    if (item.state === "running" && item.bytes && item.received) {
      const bar = document.createElement("div");
      bar.className = "bar";
      const fill = document.createElement("i");
      fill.style.width = `${Math.min(99, Math.round(item.received / item.bytes * 100))}%`;
      bar.append(fill);
      copy.append(bar);
    }
    row.append(copy);
    if (item.state === "queued" || item.state === "running") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quiet";
      button.dataset.cancel = item.id;
      button.textContent = "取消";
      row.append(button);
    }
    list.append(row);
  });
  paintWorkshopCardJob();
  if (finished) refresh();
}

function queueActive(job) {
  return ((job && job.items) || []).some((item) => item.state === "queued" || item.state === "running");
}

let workshopWatching = false;
let workshopLive = new Set();

async function watchWorkshopJob() {
  if (workshopWatching) return;
  workshopWatching = true;
  try {
    while (true) {
      await new Promise((resolve) => window.setTimeout(resolve, 1500));
      const job = await request("/api/workshop");
      paintWorkshopQueue(job);
      if (queueActive(job)) continue;
      break;
    }
  } catch (error) {
    if (error.message !== "先登录") toast("没有完成", error.message, "error");
  } finally {
    workshopWatching = false;
  }
}

document.querySelector("#mod-search").addEventListener("input", paintModRows);
document.querySelector("#mod-enabled-only").addEventListener("change", paintModRows);
document.querySelector("#workshop-lookup").addEventListener("click", async () => {
  const button = document.querySelector("#workshop-lookup");
  const query = document.querySelector("#workshop-query").value.trim();
  if (!query) {
    toast("先填一下", "贴上创意工坊链接或编号", "error");
    return;
  }
  try {
    const item = await busy(button, "查询中…", () => request(`/api/workshop?q=${encodeURIComponent(query)}`));
    showWorkshop(item);
  } catch (error) {
    toast("没有完成", error.message, "error");
  }
});

document.querySelector("#workshop-download").addEventListener("click", async () => {
  const card = document.querySelector("#workshop-card");
  const id = card.dataset.id;
  const button = document.querySelector("#workshop-download");
  if (!id) return;
  showWorkshopNote("正在开始");
  card.dataset.progress = "1";
  try {
    const data = await busy(button, "加入…", () => request("/api/workshop", {
      method: "POST",
      body: JSON.stringify({
        action: "download",
        workshop: id,
        title: card.dataset.title || "",
        bytes: Number(card.dataset.bytes || 0),
      }),
    }));
    paintWorkshopQueue(data.job);
    watchWorkshopJob();
  } catch (error) {
    toast("没有完成", error.message, "error");
  }
});

document.querySelector("#workshop-cancel").addEventListener("click", () => cancelWorkshop(document.querySelector("#workshop-card").dataset.id));

async function cancelWorkshop(id) {
  if (!id) return;
  try {
    const data = await request("/api/workshop", {
      method: "POST",
      body: JSON.stringify({ action: "cancel", workshop: id }),
    });
    paintWorkshopQueue(data.job);
  } catch (error) {
    toast("没有完成", error.message, "error");
  }
}

document.querySelector("#workshop-queue").addEventListener("click", (event) => {
  const button = event.target.closest("[data-cancel]");
  if (!button) return;
  cancelWorkshop(button.dataset.cancel);
});

document.querySelector("#time-apply").addEventListener("click", () => {
  runCommand("settimespeed", { period: document.querySelector("#time-speed").value.trim() }, true, "设置时间流速");
});

window.addEventListener("resize", drawMap);

request("/api/session").then((data) => {
  if (data.ok) showApp();
}).catch(() => {});
