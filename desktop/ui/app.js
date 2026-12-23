/* UI de FireMD Sync. Habla con el backend por los comandos de Tauri. */

const invoke = window.__TAURI__?.core?.invoke;
const el = (id) => document.getElementById(id);

/** Error de la última acción del usuario (pisa el error del motor hasta que salga bien). */
let actionError = null;
let status = null;
let waitingForBrowser = false;

/**
 * Textos de la ventana. Viven en `desktop/locales/*.json` y llegan por el comando
 * `get_strings`, ya resueltos al idioma activo: acá no hay ninguna copia.
 */
let locale = "en";
let strings = {};

/** Igual que `i18n::t` en Rust: una key sin texto se muestra tal cual. */
function t(key, params = {}) {
  return (strings[key] ?? key).replace(/\{(\w+)\}/g, (match, name) =>
    name in params ? String(params[name]) : match
  );
}

/** Plural según las reglas del idioma: `<key>.one`, `<key>.other`, … */
function tCount(key, count) {
  const form = `${key}.${new Intl.PluralRules(locale).select(count)}`;
  return t(form in strings ? form : `${key}.other`, { count });
}

/**
 * Pone el texto de cada `data-i18n`. Un hijo con `data-i18n-slot="x"` ocupa el
 * lugar de `{x}`: el markup queda en el HTML y cada idioma ordena la frase.
 */
function applyStrings() {
  document.documentElement.lang = locale;
  for (const node of document.querySelectorAll("[data-i18n]")) {
    const slots = new Map(
      [...node.querySelectorAll("[data-i18n-slot]")].map((slot) => [slot.dataset.i18nSlot, slot])
    );
    const parts = t(node.dataset.i18n).split(/\{(\w+)\}/);
    node.replaceChildren(
      ...parts.map((part, index) => (index % 2 ? (slots.get(part) ?? `{${part}}`) : part))
    );
  }
}

function setText(id, text) {
  const node = el(id);
  if (node && node.textContent !== text) node.textContent = text;
}

function setHidden(id, hidden) {
  const node = el(id);
  if (node && node.hidden !== hidden) node.hidden = hidden;
}

function setPill(text, state) {
  const pill = el("pill");
  if (pill.textContent !== text) pill.textContent = text;
  if (pill.dataset.state !== state) pill.dataset.state = state;
}

function formatTime(milliseconds) {
  if (!milliseconds) return t("ui.sync.never");
  const date = new Date(milliseconds);
  const time = date.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return t("ui.sync.last", { time });
}

/** Qué muro puso el proxy, en una frase. */
function wallMessage(wall) {
  if (wall.state === "storage-over") return t("ui.wall.storageOver");
  if (wall.state === "free-exhausted") return t("ui.wall.freeExhausted");
  if (wall.state === "pay-exhausted") return t("ui.wall.payExhausted");
  return t("ui.wall.default");
}

function renewText(renewsAt) {
  if (!renewsAt) return "";
  const date = new Date(renewsAt);
  if (Number.isNaN(date.getTime())) return "";
  const when = date.toLocaleString(locale, {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return t("ui.wall.renews", { when });
}

function render(next) {
  status = next;

  if (waitingForBrowser) setPill(t("ui.pill.waitingBrowser"), "busy");
  else if (!next.logged_in) setPill(t("ui.pill.signedOut"), "error");
  else if (next.syncing) setPill(t("ui.pill.syncing"), "busy");
  else if (next.paused) setPill(t("ui.pill.paused"), "error");
  else if (next.last_error) setPill(t("ui.pill.error"), "error");
  else if (!next.vault) setPill(t("ui.pill.noFolder"), "error");
  else setPill(t("ui.pill.upToDate"), "ok");

  const account = Boolean(next.account);
  setHidden("account-out", next.logged_in);
  setHidden("account-in", !next.logged_in);
  setHidden("agent-block", account);
  setHidden("account-email", !account);
  setText(
    "account-state",
    t(
      !next.logged_in
        ? "ui.account.signedOut"
        : account
          ? "ui.account.accountConnected"
          : "ui.account.agentConnected"
    )
  );
  setText("account-email", account && next.email ? t("ui.account.signedInAs", { email: next.email }) : "");
  setText("uid", next.uid ?? "");

  const vaultPath = el("vault-path");
  vaultPath.textContent = next.vault ?? t("ui.vault.none");
  vaultPath.classList.toggle("empty", !next.vault);
  el("reveal").disabled = !next.vault;

  const auto = el("auto");
  if (auto.checked !== next.auto) auto.checked = next.auto;
  const interval = el("interval");
  if (interval.value !== String(next.interval_secs)) interval.value = String(next.interval_secs);

  setText(
    "sync-state",
    t(next.syncing ? "ui.sync.syncing" : next.auto ? "ui.sync.automatic" : "ui.sync.manual")
  );
  setText("last-sync", formatTime(next.last_sync));

  const report = next.last_report;
  const push = report?.push ?? {};
  setText("count-pulled", String(report?.pull?.written ?? 0));
  setText("count-pushed", String(push.updated ?? 0));
  setText("count-created", String(push.created?.length ?? 0));
  setText("count-conflicts", String(push.conflicts?.length ?? 0));
  setText("count-pending", String(next.pending ?? 0));

  // El muro de cuota no es un error: los archivos están a salvo en la carpeta y
  // se suben solos cuando la cuota se renueva o llega el saldo (docs/proxy.md §2).
  const wall = next.paused;
  setHidden("notice", !wall);
  if (wall) {
    const pending = next.pending ?? 0;
    const waiting = pending ? tCount("ui.wall.pending", pending) : "";
    setText(
      "notice",
      [wallMessage(wall), waiting, renewText(wall.renews_at)].filter(Boolean).join(" ")
    );
  }

  const conflicts = el("conflicts");
  const items = push.conflicts ?? [];
  conflicts.replaceChildren(
    ...items.map((conflict) => {
      const item = document.createElement("li");
      item.textContent = conflict.conflict;
      return item;
    })
  );
  setHidden("conflicts", items.length === 0);

  const message = actionError ?? next.last_error;
  setHidden("error", !message);
  if (message) setText("error", message);
}

async function refresh() {
  try {
    render(await invoke("status"));
  } catch (error) {
    setPill(t("ui.pill.noEngine"), "error");
    setText("error", String(error));
    setHidden("error", false);
  }
}

async function run(action) {
  try {
    const result = await action();
    actionError = null;
    await refresh();
    return result;
  } catch (error) {
    actionError = typeof error === "string" ? error : (error?.message ?? String(error));
    setHidden("error", false);
    setText("error", actionError);
    setPill(t("ui.pill.error"), "error");
    return null;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  }
}

el("login").addEventListener("click", () =>
  run(async () => {
    const info = await invoke("login");
    actionError = null;
    return info;
  })
);

/**
 * Login con la cuenta del sitio: el backend abre el navegador y espera el
 * handshake en un puerto local. Mientras tanto el botón queda bloqueado y el
 * estado dice que el turno es del navegador.
 */
el("login-account").addEventListener("click", async () => {
  const button = el("login-account");
  if (button.disabled) return;
  button.disabled = true;
  waitingForBrowser = true;
  setPill(t("ui.pill.waitingBrowser"), "busy");
  try {
    await run(() => invoke("login_account"));
  } finally {
    waitingForBrowser = false;
    button.disabled = false;
    await refresh();
  }
});

el("logout").addEventListener("click", () => run(() => invoke("logout")));

el("copy").addEventListener("click", async () => {
  const uid = status?.uid;
  if (!uid) return;
  const copied = await copyText(uid);
  const button = el("copy");
  button.textContent = t(copied ? "ui.agent.copied" : "ui.agent.copyFailed");
  setTimeout(() => {
    button.textContent = t("ui.agent.copy");
  }, 1600);
});

el("pick").addEventListener("click", () =>
  run(async () => {
    const dir = await invoke("pick_folder");
    if (dir) await invoke("set_vault", { dir });
  })
);

el("reveal").addEventListener("click", () => {
  if (status?.vault) run(() => invoke("open_folder", { path: status.vault }));
});

el("sync").addEventListener("click", () => run(() => invoke("sync_now")));

el("auto").addEventListener("change", (event) =>
  run(() => invoke("set_auto", { auto: event.target.checked }))
);

el("interval").addEventListener("change", (event) =>
  run(() => invoke("set_interval", { seconds: Number(event.target.value) }))
);

invoke("app_info")
  .then((info) => setText("version", `v${info.version}`))
  .catch(() => {});

async function start() {
  try {
    ({ locale, strings } = await invoke("get_strings"));
  } finally {
    applyStrings();
    document.documentElement.classList.remove("i18n-pending");
    await refresh();
    setInterval(refresh, 1000);
  }
}

start();
