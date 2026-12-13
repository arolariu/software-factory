const POLL_INTERVAL_MS = 4000;
const SESSION_STORAGE_KEY = "sf_runner_ui_session";
const GIB = 1024 * 1024 * 1024;
const HOST_RESERVED_GIB = 4;
const DISK_PER_SESSION_GIB = 10;
const DEFAULT_CPUS = 2.0;
const DEFAULT_MEMORY_GIB = 3;
const TAB_ORDER = ["connection", "readiness", "resources", "service"];

const CHECK_META = {
  data: {
    label: "Data directory",
    remedy: "Ensure FACTORY_RUNNER_HOME points to a writable user-private folder.",
  },
  settings: {
    label: "Settings schema",
    remedy: "Fix invalid fields in Resources or click Reset defaults.",
  },
  engine: {
    label: "Container engine",
    remedy: "Start Docker Desktop, Rancher Desktop, or Podman machine, then click Re-check.",
  },
  limits: {
    label: "Resource limits",
    remedy: "Requires a running container engine with cgroup limit enforcement.",
  },
  git: {
    label: "Host Git",
    remedy: "Install Git 2.38 or newer and ensure it is available on PATH.",
  },
  resources: {
    label: "Host resources",
    remedy: "Ensure the data directory volume is mounted and readable.",
  },
  image: {
    label: "Session image",
    remedy: "Click Build image once the container engine is running.",
  },
  network: {
    label: "Outbound network",
    remedy: "Check firewall or proxy rules allowing outbound HTTPS to ghcr.io and api.github.com.",
  },
};

const state = {
  activeTab: "connection",
  sessionToken: null,
  csrfToken: null,
  snapshot: null,
  doctorReport: null,
  doctorBusy: false,
  doctorBuilding: false,
  doctorError: null,
  openChecks: new Set(),
  autoExpandedFailure: false,
  pairBusy: false,
  pairError: null,
  pairNotice: null,
  pairConfirmUnpair: false,
  serviceBusy: false,
  serviceError: null,
  serviceWarnings: [],
  dirtySettingsFields: new Set(),
  serverFieldErrors: {},
  settingsBusy: false,
  settingsFeedback: null,
  settingsFeedbackIsError: false,
  shuttingDown: false,
  ticketDraft: "",
  nameDraft: "",
  connectionRenderKey: null,
  serviceRenderKey: null,
  doctorRenderKey: null,
};

const els = {
  version: document.getElementById("runner-version"),
  statusLinkBadge: document.getElementById("status-link-badge"),
  statusServiceBadge: document.getElementById("status-service-badge"),
  shutdownBtn: document.getElementById("btn-shutdown"),
  globalBanner: document.getElementById("global-banner"),
  tabButtons: Array.from(document.querySelectorAll(".folder-tab")),
  tabPanels: {
    connection: document.getElementById("panel-connection"),
    readiness: document.getElementById("panel-readiness"),
    resources: document.getElementById("panel-resources"),
    service: document.getElementById("panel-service"),
  },
  tabBadges: {
    connection: document.getElementById("tab-badge-connection"),
    readiness: document.getElementById("tab-badge-readiness"),
    resources: document.getElementById("tab-badge-resources"),
    service: document.getElementById("tab-badge-service"),
  },
  tabSubs: {
    connection: document.getElementById("tab-sub-connection"),
    readiness: document.getElementById("tab-sub-readiness"),
    resources: document.getElementById("tab-sub-resources"),
    service: document.getElementById("tab-sub-service"),
  },
  connectionContent: document.getElementById("connection-content"),
  doctorSubtitle: document.getElementById("doctor-subtitle"),
  doctorBody: document.getElementById("doctor-body"),
  doctorRecheckBtn: document.getElementById("btn-doctor-recheck"),
  doctorRecheckLabel: document.getElementById("btn-doctor-recheck-label"),
  doctorBuildBtn: document.getElementById("btn-doctor-build"),
  doctorBuildLabel: document.getElementById("btn-doctor-build-label"),
  capacityInstrument: document.getElementById("capacity-instrument"),
  capFigure: document.getElementById("cap-figure"),
  capStatusBadge: document.getElementById("cap-status-badge"),
  barCardCpu: document.getElementById("bar-card-cpu"),
  barTitleCpu: document.getElementById("bar-title-cpu"),
  barLimitCpu: document.getElementById("bar-limit-cpu"),
  barFitsCpu: document.getElementById("bar-fits-cpu"),
  barProgCpu: document.getElementById("bar-prog-cpu"),
  barSubCpu: document.getElementById("bar-sub-cpu"),
  barCardRam: document.getElementById("bar-card-ram"),
  barTitleRam: document.getElementById("bar-title-ram"),
  barLimitRam: document.getElementById("bar-limit-ram"),
  barFitsRam: document.getElementById("bar-fits-ram"),
  barProgRam: document.getElementById("bar-prog-ram"),
  barSubRam: document.getElementById("bar-sub-ram"),
  barCardDisk: document.getElementById("bar-card-disk"),
  barTitleDisk: document.getElementById("bar-title-disk"),
  barLimitDisk: document.getElementById("bar-limit-disk"),
  barFitsDisk: document.getElementById("bar-fits-disk"),
  barProgDisk: document.getElementById("bar-prog-disk"),
  barSubDisk: document.getElementById("bar-sub-disk"),
  presetButtons: Array.from(document.querySelectorAll("[data-preset]")),
  settingsForm: document.getElementById("settings-form"),
  settingsDiscardBtn: document.getElementById("btn-settings-discard"),
  settingsResetBtn: document.getElementById("btn-settings-reset"),
  settingsSaveBtn: document.getElementById("btn-settings-save"),
  settingsFeedback: document.getElementById("settings-feedback"),
  settingsCliPreview: document.getElementById("settings-cli-preview"),
  copyCliBtn: document.getElementById("btn-copy-cli"),
  inputCapacity: document.getElementById("input-capacity"),
  inputCpus: document.getElementById("input-cpus"),
  inputMemory: document.getElementById("input-memory"),
  inputMountPaths: document.getElementById("input-mount-paths"),
  chipCapacity: document.getElementById("chip-capacity"),
  chipCpus: document.getElementById("chip-cpusPerSession"),
  chipMemory: document.getElementById("chip-memoryGibPerSession"),
  chipMountPaths: document.getElementById("chip-mountPaths"),
  serviceActions: document.getElementById("service-actions"),
  serviceBody: document.getElementById("service-body"),
  footerDataDir: document.getElementById("footer-data-dir"),
  dataDir: document.getElementById("data-dir"),
  iconTemplates: document.getElementById("icon-templates"),
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined && text !== null) {
    node.textContent = String(text);
  }
  return node;
}

function iconNode(name) {
  if (!els.iconTemplates) {
    return document.createDocumentFragment();
  }
  const src = els.iconTemplates.content.querySelector(`svg[data-icon="${name}"]`);
  return src ? src.cloneNode(true) : document.createDocumentFragment();
}

function setBadge(node, family, text, withDot) {
  node.dataset.family = family;
  node.replaceChildren();
  if (withDot) {
    node.appendChild(el("span", "badge-dot"));
  }
  node.appendChild(document.createTextNode(text));
}

function makeBadge(family, text, withDot) {
  const badge = el("span", "badge");
  setBadge(badge, family, text, withDot);
  return badge;
}

function makeCopyButton(label, textToCopy) {
  const btn = el("button", "copy-btn");
  btn.type = "button";
  const renderRest = () => {
    btn.classList.remove("copied");
    btn.replaceChildren(iconNode("copy"), el("span", null, label));
  };
  renderRest();
  btn.addEventListener("click", () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(textToCopy).catch(() => {});
    }
    btn.classList.add("copied");
    btn.replaceChildren(iconNode("check"), el("span", null, "Copied"));
    window.setTimeout(renderRest, 1500);
  });
  return btn;
}

function showGlobalBanner(message, isError, codeToken) {
  if (!message) {
    els.globalBanner.classList.add("hidden");
    els.globalBanner.replaceChildren();
    els.globalBanner.setAttribute("role", "status");
    return;
  }
  els.globalBanner.replaceChildren();
  if (codeToken && message.includes(codeToken)) {
    const [before, after] = message.split(codeToken);
    els.globalBanner.appendChild(document.createTextNode(before));
    els.globalBanner.appendChild(el("code", "inline-code", codeToken));
    els.globalBanner.appendChild(document.createTextNode(after));
  } else {
    els.globalBanner.textContent = message;
  }
  els.globalBanner.className = isError ? "banner banner-error" : "banner";
  els.globalBanner.setAttribute("role", isError ? "alert" : "status");
}

async function apiFetch(path, options) {
  const opts = options ? { ...options } : {};
  const method = (opts.method || "GET").toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (state.sessionToken) {
    headers["Authorization"] = `Bearer ${state.sessionToken}`;
  }
  if (method !== "GET" && method !== "HEAD") {
    if (state.csrfToken) {
      headers["X-CSRF-Token"] = state.csrfToken;
    }
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
  }
  const resp = await fetch(path, {
    ...opts,
    method,
    headers,
    credentials: "omit",
  });
  let data = null;
  const text = await resp.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!resp.ok) {
    const err = new Error(
      (data && data.error) || `Request failed (${resp.status})`
    );
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

function parseTicketPreview(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { state: "empty" };
  }
  if (!trimmed.startsWith("sf-pair-1.")) {
    return { state: "invalid", message: "Ticket must start with sf-pair-1." };
  }
  const encoded = trimmed.slice("sf-pair-1.".length);
  if (!encoded || encoded.length > 4096) {
    return { state: "invalid", message: "Ticket payload is empty or exceeds 4 KiB." };
  }
  try {
    const pad = encoded.length % 4 === 0 ? "" : "=".repeat(4 - (encoded.length % 4));
    const json = window.atob(encoded.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const parsed = JSON.parse(json);
    if (parsed.v !== 1 || !parsed.gateway || !parsed.gateway.id || !parsed.secret) {
      return {
        state: "invalid",
        message: "Ticket is missing required gateway or version fields.",
      };
    }
    const hasDirect =
      Array.isArray(parsed.gateway.direct) && parsed.gateway.direct.length > 0;
    const hasRelay = Boolean(parsed.gateway.relay);
    if (!hasDirect && !hasRelay) {
      return { state: "invalid", message: "Ticket has no direct address or relay route." };
    }
    const route =
      hasDirect && hasRelay
        ? "Direct + Relay fallback"
        : hasDirect
          ? "Direct"
          : "Relay only";
    const id = String(parsed.gateway.id);
    const idShort =
      id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-6)}` : id;
    // Never retain or expose parsed.secret.
    return {
      state: "valid",
      instanceName: parsed.instanceName ? String(parsed.instanceName) : `Factory (${idShort})`,
      gatewayShort: idShort,
      route,
    };
  } catch {
    return { state: "invalid", message: "Ticket is truncated or not valid base64url JSON." };
  }
}

function computeCapacity(settings, resources) {
  if (!resources) {
    return null;
  }
  const cpus = settings.cpusPerSession ?? DEFAULT_CPUS;
  const memGib = settings.memoryGibPerSession ?? DEFAULT_MEMORY_GIB;
  const totalMemGib = Math.floor(resources.memoryBytes / GIB);
  const freeDiskGib = Math.floor(resources.freeDiskBytes / GIB);
  const usableMemGib = Math.max(0, totalMemGib - HOST_RESERVED_GIB);

  const byCores = cpus > 0 ? Math.floor(resources.cores / cpus) : 999;
  const byMemory = memGib > 0 ? Math.floor(usableMemGib / memGib) : 999;
  const byDisk = Math.floor(freeDiskGib / DISK_PER_SESSION_GIB);

  const autoCapacity = Math.max(1, Math.min(byCores, byMemory, byDisk));
  const isOverride = settings.capacity !== null && settings.capacity !== undefined;
  const effective = Math.max(1, isOverride ? settings.capacity : autoCapacity);

  let bottleneck = "CPU cores";
  if (byMemory <= byCores && byMemory <= byDisk) {
    bottleneck = "Host memory";
  } else if (byDisk <= byCores && byDisk <= byMemory) {
    bottleneck = "Free disk";
  }

  return {
    effective,
    autoCapacity,
    isOverride,
    exceedsAuto: isOverride && effective > autoCapacity,
    bottleneck,
    cpus,
    memGib,
    cores: resources.cores,
    totalMemGib,
    usableMemGib,
    freeDiskGib,
    byCores,
    byMemory,
    byDisk,
    cpuUsagePct: Math.min(
      100,
      Math.round(((effective * cpus) / Math.max(1, resources.cores)) * 100)
    ),
    memUsagePct: Math.min(
      100,
      Math.round(((effective * memGib) / Math.max(1, usableMemGib)) * 100)
    ),
    diskUsagePct: Math.min(
      100,
      Math.round(((effective * DISK_PER_SESSION_GIB) / Math.max(1, freeDiskGib)) * 100)
    ),
  };
}

function humanizeCheck(check, allChecks) {
  const meta = CHECK_META[check.name] || {
    label: check.name,
    remedy: "Inspect the diagnostic detail and click Re-check.",
  };
  const engineFailed = allChecks.some(
    (c) => c.name === "engine" && c.status === "fail"
  );
  let summary = check.detail;

  if (check.status === "ok") {
    if (check.name === "data") {
      summary = "Writable runner data directory verified";
    } else if (check.name === "settings") {
      summary = "Valid settings schema";
    } else if (check.name === "git") {
      summary = `Git ${check.detail}`;
    } else if (check.name === "network") {
      summary = "Registry (ghcr.io) and GitHub API reachable";
    }
  } else if (check.name === "engine") {
    summary = "No container engine answered (Docker or Podman not running)";
  } else if ((check.name === "limits" || check.name === "image") && engineFailed) {
    summary = "Blocked until a container engine is running";
  }

  return {
    ...check,
    label: meta.label,
    summary,
    remedy: check.status !== "ok" ? meta.remedy : null,
  };
}

function summarizeStatus(snap, doc) {
  let linkBadge = { text: "Not paired", family: "waiting", tabText: "Unpaired" };
  if (snap && snap.pairing) {
    if (snap.pairing.state === "pending_claim") {
      linkBadge = { text: "Claim pending", family: "decision", tabText: "Pending" };
    } else if (snap.pairing.state === "needs_copilot") {
      linkBadge = { text: "Copilot approval needed", family: "decision", tabText: "Approve" };
    } else if (snap.daemon && snap.daemon.running && snap.daemon.snapshot) {
      const linkState = snap.daemon.snapshot.state;
      if (linkState === "connected") {
        const pathLabel = snap.daemon.snapshot.path
          ? `Connected (${snap.daemon.snapshot.path})`
          : "Connected";
        linkBadge = { text: pathLabel, family: "ready", tabText: "Connected" };
      } else if (linkState === "update_required" || linkState === "error") {
        linkBadge = {
          text: linkState === "update_required" ? "Update required" : "Link error",
          family: "failed",
          tabText: linkState === "update_required" ? "Update" : "Error",
        };
      } else {
        linkBadge = { text: `Paired (${linkState})`, family: "working", tabText: "Paired" };
      }
    } else {
      linkBadge = { text: "Paired (daemon stopped)", family: "action", tabText: "Stopped" };
    }
  }

  let serviceBadge = { text: "Loading", family: "waiting" };
  if (snap && snap.service) {
    serviceBadge = !snap.service.supported
      ? { text: "Unsupported", family: "waiting" }
      : snap.service.running
        ? { text: "Running", family: "ready" }
        : snap.service.installed
          ? { text: "Stopped", family: "waiting" }
          : { text: "Not installed", family: "waiting" };
  }

  const checks = (doc && Array.isArray(doc.checks) && doc.checks) || [];
  const okCount = checks.filter((c) => c.status === "ok").length;
  const failCount = checks.filter((c) => c.status === "fail").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  const engineOk = !checks.some((c) => c.name === "engine" && c.status === "fail");
  const imageOk = !checks.some((c) => c.name === "image" && c.status !== "ok");

  let doctorBadge = { text: state.doctorBusy ? "Checking" : "Pending", family: "waiting" };
  if (doc) {
    if (failCount > 0) {
      doctorBadge = { text: `${failCount} blocked`, family: "failed" };
    } else if (warnCount > 0) {
      doctorBadge = { text: `${okCount}/${checks.length} · ${warnCount} note`, family: "working" };
    } else {
      doctorBadge = { text: `${okCount}/${checks.length} ready`, family: "ready" };
    }
  }

  return {
    linkBadge,
    serviceBadge,
    doctorBadge,
    okCount,
    failCount,
    warnCount,
    totalChecks: checks.length,
    engineOk,
    imageOk,
  };
}

function selectTab(tabName, moveFocus) {
  if (!TAB_ORDER.includes(tabName)) {
    return;
  }
  state.activeTab = tabName;
  for (const btn of els.tabButtons) {
    const isSel = btn.dataset.tab === tabName;
    btn.setAttribute("aria-selected", String(isSel));
    btn.tabIndex = isSel ? 0 : -1;
    if (isSel && moveFocus) {
      btn.focus();
    }
  }
  for (const key of TAB_ORDER) {
    const panel = els.tabPanels[key];
    if (panel) {
      panel.classList.toggle("hidden", key !== tabName);
    }
  }
  if (window.location.hash !== `#${tabName}`) {
    window.history.replaceState(null, "", `#${tabName}`);
  }
}

function readDraftSettingsFromInputs() {
  const cap = parseOptionalInt(els.inputCapacity, "capacity");
  const cpus = parseOptionalFloat(els.inputCpus, "cpusPerSession");
  const mem = parseOptionalInt(els.inputMemory, "memoryGibPerSession");
  const mount = els.inputMountPaths.value || null;
  const saved = (state.snapshot && state.snapshot.settings) || {};

  return {
    values: {
      capacity: cap.ok ? cap.value : (saved.capacity ?? null),
      cpusPerSession: cpus.ok ? cpus.value : (saved.cpusPerSession ?? null),
      memoryGibPerSession: mem.ok ? mem.value : (saved.memoryGibPerSession ?? null),
      mountPaths: mount,
    },
    parsed: { cap, cpus, mem, mount },
  };
}

function validateClientSettings() {
  const { parsed } = readDraftSettingsFromInputs();
  const errs = {};

  if (!parsed.cap.ok) {
    errs.capacity = parsed.cap.message;
  } else if (
    parsed.cap.value !== null &&
    (parsed.cap.value < 1 || parsed.cap.value > 256)
  ) {
    errs.capacity = "Must be a whole number from 1 to 256.";
  }

  if (!parsed.cpus.ok) {
    errs.cpusPerSession = parsed.cpus.message;
  } else if (
    parsed.cpus.value !== null &&
    (parsed.cpus.value < 0.5 || parsed.cpus.value > 64)
  ) {
    errs.cpusPerSession = "Must be between 0.5 and 64 CPUs.";
  }

  if (!parsed.mem.ok) {
    errs.memoryGibPerSession = parsed.mem.message;
  } else if (
    parsed.mem.value !== null &&
    (parsed.mem.value < 1 || parsed.mem.value > 256)
  ) {
    errs.memoryGibPerSession = "Must be a whole number from 1 to 256 GiB.";
  }

  return errs;
}

function buildCliPreview(values) {
  const parts = ["factory-runner config set"];
  parts.push(`--capacity ${values.capacity ?? "auto"}`);
  parts.push(`--cpus-per-session ${values.cpusPerSession ?? "auto"}`);
  parts.push(`--memory-gib-per-session ${values.memoryGibPerSession ?? "auto"}`);
  parts.push(`--mount-paths ${values.mountPaths || "auto"}`);
  return parts.join(" ");
}

function isSettingsDirty() {
  const saved = (state.snapshot && state.snapshot.settings) || {};
  const savedCap = saved.capacity ?? null;
  const savedCpus = saved.cpusPerSession ?? null;
  const savedMem = saved.memoryGibPerSession ?? null;
  const savedMount = saved.mountPaths || null;

  const capText = els.inputCapacity.value.trim();
  const cpuText = els.inputCpus.value.trim();
  const memText = els.inputMemory.value.trim();
  const mountText = els.inputMountPaths.value || null;

  const capVal = capText === "" ? null : Number(capText);
  const cpuVal = cpuText === "" ? null : Number(cpuText);
  const memVal = memText === "" ? null : Number(memText);

  return (
    capVal !== savedCap ||
    cpuVal !== savedCpus ||
    memVal !== savedMem ||
    mountText !== savedMount ||
    els.inputCapacity.validity.badInput ||
    els.inputCpus.validity.badInput ||
    els.inputMemory.validity.badInput
  );
}

function renderChromeAndTabs() {
  const snap = state.snapshot;
  const doc = state.doctorReport;
  const sum = summarizeStatus(snap, doc);
  const { values } = readDraftSettingsFromInputs();
  const cap = doc && doc.resources ? computeCapacity(values, doc.resources) : null;
  const dirty = snap ? isSettingsDirty() : false;

  if (snap) {
    els.version.textContent = `v${snap.version}`;
    els.version.classList.remove("hidden");
    els.dataDir.textContent = snap.dataDir;
    els.footerDataDir.classList.remove("hidden");
  }

  setBadge(els.statusLinkBadge, sum.linkBadge.family, sum.linkBadge.text, true);
  if (snap) {
    setBadge(
      els.statusServiceBadge,
      sum.serviceBadge.family,
      `Service: ${sum.serviceBadge.text}`,
      false
    );
    els.statusServiceBadge.classList.remove("hidden");
  }

  setBadge(els.tabBadges.connection, sum.linkBadge.family, sum.linkBadge.tabText, false);
  els.tabSubs.connection.textContent =
    snap && snap.pairing
      ? `${snap.pairing.instanceName} · ${snap.pairing.runnerName}`
      : "Pair with Software Factory";

  setBadge(els.tabBadges.readiness, sum.doctorBadge.family, sum.doctorBadge.text, false);
  if (doc) {
    const capText = cap ? `${cap.effective} sessions` : doc.capacity ? `${doc.capacity} sessions` : "capacity unknown";
    els.tabSubs.readiness.textContent = `${sum.engineOk ? "Engine up" : "Engine offline"} · ${capText}`;
  } else {
    els.tabSubs.readiness.textContent = state.doctorBusy
      ? "Running host checks…"
      : "Click Re-check to inspect host";
  }

  if (dirty) {
    setBadge(els.tabBadges.resources, "working", "Unsaved", false);
  } else {
    const anyOverride =
      values.capacity !== null ||
      values.cpusPerSession !== null ||
      values.memoryGibPerSession !== null ||
      Boolean(values.mountPaths);
    setBadge(
      els.tabBadges.resources,
      anyOverride ? "ready" : "waiting",
      anyOverride ? "Custom" : "Auto",
      false
    );
  }
  const displayCpus = values.cpusPerSession ?? DEFAULT_CPUS;
  const displayMem = values.memoryGibPerSession ?? DEFAULT_MEMORY_GIB;
  els.tabSubs.resources.textContent = `${displayCpus} CPU · ${displayMem} GiB / session`;

  setBadge(els.tabBadges.service, sum.serviceBadge.family, sum.serviceBadge.text, false);
  els.tabSubs.service.textContent =
    snap && snap.service
      ? snap.service.installed
        ? "Starts on login"
        : snap.service.supported
          ? "Manual foreground"
          : "Unsupported on this OS"
      : "Checking background service…";
}

function updateTicketPreviewInPlace() {
  const slot = document.getElementById("ticket-preview-slot");
  const input = document.getElementById("input-ticket");
  if (!slot || !input) {
    return;
  }
  const preview = parseTicketPreview(state.ticketDraft);
  const invalid = preview.state === "invalid" || Boolean(state.pairError);
  if (invalid) {
    input.setAttribute("aria-invalid", "true");
  } else {
    input.removeAttribute("aria-invalid");
  }

  slot.replaceChildren();
  if (preview.state === "valid") {
    const box = el("div", "ticket-preview is-valid");
    const left = el("span");
    left.appendChild(el("strong", null, "Verified ticket: "));
    left.appendChild(document.createTextNode(`${preview.instanceName} · Gateway `));
    left.appendChild(el("span", "mono", preview.gatewayShort));
    box.appendChild(left);
    box.appendChild(makeBadge("ready", preview.route, false));
    slot.appendChild(box);
  } else if (preview.state === "invalid") {
    const box = el("div", "ticket-preview is-invalid", preview.message);
    box.setAttribute("role", "alert");
    slot.appendChild(box);
  }
}

function renderConnection(snap) {
  const sum = summarizeStatus(snap, state.doctorReport);
  els.tabPanels.connection.setAttribute("aria-busy", String(state.pairBusy));

  if (!snap.pairing) {
    state.pairConfirmUnpair = false;
    const renderKey = JSON.stringify([
      "unpaired",
      state.pairBusy,
      state.pairError,
      state.pairNotice,
      snap.pairingError || null,
      snap.keyStoreError || null,
      snap.keyBackend || null,
      snap.defaultRunnerName || null,
    ]);
    if (
      state.connectionRenderKey === renderKey &&
      document.getElementById("input-ticket")
    ) {
      updateTicketPreviewInPlace();
      return;
    }
    state.connectionRenderKey = renderKey;
    els.connectionContent.replaceChildren();

    const bar = el("div", "station-bar");
    const titleWrap = el("div");
    titleWrap.appendChild(el("h2", null, "Pair with Software Factory"));
    titleWrap.appendChild(
      el(
        "p",
        null,
        "Generate a single-use pairing ticket in Software Factory (Settings › Runners) and paste it below."
      )
    );
    bar.appendChild(titleWrap);
    if (snap.keyBackend) {
      bar.appendChild(el("span", "chip mono", `Key store: ${snap.keyBackend}`));
    }
    els.connectionContent.appendChild(bar);

    const body = el("div", "ledger-row");

    if (state.pairNotice) {
      const notice = el("div", "info-banner stack-gap-bottom", state.pairNotice);
      notice.setAttribute("role", "status");
      body.appendChild(notice);
    }

    const form = el("form");
    form.noValidate = true;
    form.addEventListener("submit", onPairSubmit);

    const grid = el("div", "pair-grid");

    const ticketGroup = el("div", "field-group");
    const ticketLabel = el("label");
    ticketLabel.setAttribute("for", "input-ticket");
    ticketLabel.appendChild(el("span", null, "Pairing ticket"));
    ticketLabel.appendChild(el("span", "chip mono", "sf-pair-1.…"));
    const ticketInput = el("input", "input mono-input");
    ticketInput.id = "input-ticket";
    ticketInput.type = "text";
    ticketInput.autocomplete = "off";
    ticketInput.spellcheck = false;
    ticketInput.placeholder = "sf-pair-1....";
    ticketInput.value = state.ticketDraft;
    ticketInput.disabled = state.pairBusy;
    ticketInput.setAttribute("aria-describedby", "hint-ticket");
    ticketInput.addEventListener("input", (e) => {
      state.ticketDraft = e.target.value;
      if (state.pairError) {
        state.pairError = null;
        const errNode = document.getElementById("pair-error-banner");
        if (errNode) {
          errNode.remove();
        }
      }
      updateTicketPreviewInPlace();
    });
    const ticketHint = el(
      "span",
      "field-hint",
      "Single-use secret stays in memory and is never written to disk or logs."
    );
    ticketHint.id = "hint-ticket";
    ticketGroup.append(ticketLabel, ticketInput, ticketHint);

    const nameGroup = el("div", "field-group");
    const nameLabel = el("label", null, "Runner name");
    nameLabel.setAttribute("for", "input-runner-name");
    const nameInput = el("input", "input");
    nameInput.id = "input-runner-name";
    nameInput.type = "text";
    nameInput.placeholder = snap.defaultRunnerName || "factory-runner";
    nameInput.value = state.nameDraft;
    nameInput.disabled = state.pairBusy;
    nameInput.setAttribute("aria-describedby", "hint-runner-name");
    nameInput.addEventListener("input", (e) => {
      state.nameDraft = e.target.value;
    });
    const nameHint = el(
      "span",
      "field-hint",
      "Friendly host label shown in Software Factory."
    );
    nameHint.id = "hint-runner-name";
    nameGroup.append(nameLabel, nameInput, nameHint);

    grid.append(ticketGroup, nameGroup);
    form.appendChild(grid);

    const previewSlot = el("div");
    previewSlot.id = "ticket-preview-slot";
    form.appendChild(previewSlot);

    if (snap.pairingError) {
      const err = el("div", "error-banner stack-gap-top", snap.pairingError);
      err.setAttribute("role", "alert");
      form.appendChild(err);
    }
    if (snap.keyStoreError) {
      const err = el("div", "error-banner stack-gap-top", snap.keyStoreError);
      err.setAttribute("role", "alert");
      form.appendChild(err);
    }
    if (state.pairError) {
      const err = el("div", "error-banner stack-gap-top", state.pairError);
      err.id = "pair-error-banner";
      err.setAttribute("role", "alert");
      form.appendChild(err);
    }

    const footer = el("div", "pair-footer");
    footer.appendChild(
      el(
        "span",
        "field-hint",
        "Connects over one outbound encrypted factory-link (iroh) tunnel — no open ports required."
      )
    );
    const submitBtn = el("button", "btn btn-primary");
    submitBtn.type = "submit";
    submitBtn.disabled = state.pairBusy;
    submitBtn.append(
      iconNode("link"),
      el("span", null, state.pairBusy ? "Connecting…" : "Connect runner")
    );
    footer.appendChild(submitBtn);
    form.appendChild(footer);

    body.appendChild(form);
    els.connectionContent.appendChild(body);
    updateTicketPreviewInPlace();
    return;
  }

  // Paired state — keyed so 4-second polling never drops focus on Unpair/Copy buttons!
  const daemonSnap = snap.daemon && snap.daemon.snapshot;
  const pairedRenderKey = JSON.stringify([
    "paired",
    snap.pairing.instanceName,
    snap.pairing.runnerName,
    snap.pairing.pairedAt || null,
    snap.pairing.state,
    snap.publicKeyId || null,
    snap.keyBackend || null,
    snap.keyStoreError || null,
    Boolean(snap.daemon && snap.daemon.running),
    daemonSnap ? daemonSnap.state : null,
    daemonSnap ? daemonSnap.path : null,
    daemonSnap ? daemonSnap.capacity : null,
    daemonSnap ? daemonSnap.lastHeartbeatAt : null,
    daemonSnap ? daemonSnap.lastError : null,
    state.pairBusy,
    state.pairConfirmUnpair,
    state.pairError,
  ]);
  if (state.connectionRenderKey === pairedRenderKey) {
    return;
  }
  state.connectionRenderKey = pairedRenderKey;
  els.connectionContent.replaceChildren();

  const bar = el("div", "station-bar");
  const titleWrap = el("div");
  titleWrap.appendChild(el("h2", null, `Paired with ${snap.pairing.instanceName}`));
  const sub = el("p");
  sub.appendChild(document.createTextNode("Runner identity "));
  sub.appendChild(el("strong", "mono", snap.pairing.runnerName));
  if (snap.pairing.pairedAt) {
    sub.appendChild(document.createTextNode(` · Paired ${snap.pairing.pairedAt}`));
  }
  titleWrap.appendChild(sub);
  bar.appendChild(titleWrap);

  const controls = el("div", "action-group");
  if (!state.pairConfirmUnpair) {
    const unpairBtn = el("button", "btn btn-danger btn-sm", "Unpair");
    unpairBtn.type = "button";
    unpairBtn.disabled = state.pairBusy;
    unpairBtn.addEventListener("click", () => {
      state.pairConfirmUnpair = true;
      state.pairError = null;
      renderConnection(state.snapshot);
    });
    controls.appendChild(unpairBtn);
  } else {
    const confirmBtn = el(
      "button",
      "btn btn-destructive btn-sm",
      state.pairBusy ? "Unpairing…" : "Confirm unpair"
    );
    confirmBtn.type = "button";
    confirmBtn.disabled = state.pairBusy;
    confirmBtn.addEventListener("click", onUnpairConfirm);

    const cancelBtn = el("button", "btn btn-sm", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.disabled = state.pairBusy;
    cancelBtn.addEventListener("click", () => {
      state.pairConfirmUnpair = false;
      renderConnection(state.snapshot);
    });
    controls.append(confirmBtn, cancelBtn);
  }
  bar.appendChild(controls);
  els.connectionContent.appendChild(bar);

  if (snap.pairing.state === "pending_claim") {
    const row = el("div", "ledger-row");
    const amber = el("div", "decision-banner");
    amber.setAttribute("role", "status");
    const msg = el("div");
    msg.appendChild(el("strong", null, "Pairing claim timed out after sending"));
    msg.appendChild(document.createElement("br"));
    msg.appendChild(
      document.createTextNode(
        `The background runner will reconcile automatically with "${snap.pairing.instanceName}" on connect, or click Unpair to reset.`
      )
    );
    amber.append(msg, makeBadge("decision", "Pending claim", false));
    row.appendChild(amber);
    els.connectionContent.appendChild(row);
  } else if (snap.pairing.state === "needs_copilot") {
    const row = el("div", "ledger-row");
    const amber = el("div", "decision-banner");
    amber.setAttribute("role", "status");
    const msg = el("div");
    msg.appendChild(el("strong", null, "Approval needed in Software Factory"));
    msg.appendChild(document.createElement("br"));
    msg.appendChild(
      document.createTextNode(
        `Finish approving Copilot for "${snap.pairing.runnerName}" in "${snap.pairing.instanceName}" (Settings › Runners) before sessions can dispatch.`
      )
    );
    amber.append(msg, makeBadge("decision", "Waiting on owner", false));
    row.appendChild(amber);
    els.connectionContent.appendChild(row);
  }

  const kv = el("div", "kv-grid");

  const linkCell = el("div", "kv-cell");
  linkCell.appendChild(el("span", "kv-label", "Link State"));
  const linkVal = el("span", "kv-val");
  linkVal.appendChild(makeBadge(sum.linkBadge.family, sum.linkBadge.text, true));
  if (daemonSnap && daemonSnap.capacity !== null && daemonSnap.capacity !== undefined) {
    linkVal.appendChild(el("span", "chip tabular", `capacity ${daemonSnap.capacity}`));
  }
  linkCell.appendChild(linkVal);
  kv.appendChild(linkCell);

  const keyCell = el("div", "kv-cell");
  keyCell.appendChild(el("span", "kv-label", "Key Store Backend"));
  keyCell.appendChild(el("span", "kv-val mono", snap.keyBackend || "unknown"));
  kv.appendChild(keyCell);

  const hbCell = el("div", "kv-cell");
  hbCell.appendChild(el("span", "kv-label", "Last Heartbeat"));
  hbCell.appendChild(
    el(
      "span",
      "kv-val mono tabular",
      daemonSnap && daemonSnap.lastHeartbeatAt
        ? daemonSnap.lastHeartbeatAt
        : snap.daemon && snap.daemon.running
          ? "Connecting…"
          : "Daemon stopped"
    )
  );
  kv.appendChild(hbCell);

  els.connectionContent.appendChild(kv);

  const detailRow = el("div", "ledger-row");
  if (snap.publicKeyId) {
    const pRow = el("div", "path-row");
    const left = el("div");
    left.appendChild(el("div", "kv-label", "Runner Public Endpoint ID"));
    left.appendChild(el("div", "mono path-text", snap.publicKeyId));
    pRow.append(left, makeCopyButton("Copy ID", snap.publicKeyId));
    detailRow.appendChild(pRow);
  }
  if (!snap.daemon || !snap.daemon.running) {
    const note = el("div", "info-banner stack-gap-top");
    const msg = el("span");
    msg.appendChild(
      document.createTextNode(
        "Background daemon is stopped. Turn on the background service under Service & Paths or run "
      )
    );
    msg.appendChild(el("code", "inline-code", "factory-runner run"));
    msg.appendChild(document.createTextNode(" to bring this link online."));
    note.appendChild(msg);
    detailRow.appendChild(note);
  }
  if (daemonSnap && daemonSnap.lastError) {
    const err = el("div", "error-banner stack-gap-top", daemonSnap.lastError);
    err.setAttribute("role", "alert");
    detailRow.appendChild(err);
  }
  if (snap.keyStoreError) {
    const err = el("div", "error-banner stack-gap-top", snap.keyStoreError);
    err.setAttribute("role", "alert");
    detailRow.appendChild(err);
  }
  if (state.pairError) {
    const err = el("div", "error-banner stack-gap-top", state.pairError);
    err.setAttribute("role", "alert");
    detailRow.appendChild(err);
  }
  if (detailRow.childElementCount > 0) {
    els.connectionContent.appendChild(detailRow);
  }
}

function renderDoctor() {
  const doc = state.doctorReport;
  const sum = summarizeStatus(state.snapshot, doc);
  const canBuild = Boolean(doc) && sum.engineOk && !state.doctorBusy;
  const promoteBuild = Boolean(doc) && sum.engineOk && !sum.imageOk;

  els.tabPanels.readiness.setAttribute("aria-busy", String(state.doctorBusy));
  els.doctorRecheckBtn.disabled = state.doctorBusy;
  els.doctorBuildBtn.disabled = !canBuild;
  els.doctorRecheckLabel.textContent =
    state.doctorBusy && !state.doctorBuilding ? "Checking…" : "Re-check";
  els.doctorBuildLabel.textContent = state.doctorBuilding
    ? "Building image…"
    : "Build image";
  els.doctorBuildBtn.className = promoteBuild
    ? "btn btn-primary btn-sm"
    : "btn btn-sm";
  els.doctorBuildBtn.title =
    doc && !sum.engineOk
      ? "Start Docker Desktop, Rancher Desktop, or Podman before building the session image."
      : "Build the pinned BYOC session container image.";

  if (doc) {
    els.doctorSubtitle.textContent =
      sum.failCount > 0
        ? `${sum.failCount} blocking issue${sum.failCount === 1 ? "" : "s"} found — click any check row for next steps and raw diagnostics.`
        : "All required host checks passed.";
  }

  const renderKey = JSON.stringify([
    state.doctorBusy,
    state.doctorBuilding,
    state.doctorError,
    doc,
    Array.from(state.openChecks).sort(),
  ]);
  if (state.doctorRenderKey === renderKey) {
    return;
  }
  state.doctorRenderKey = renderKey;
  els.doctorBody.replaceChildren();

  if (state.doctorError) {
    const errWrap = el("div", "ledger-row");
    const err = el("div", "error-banner", state.doctorError);
    err.setAttribute("role", "alert");
    errWrap.appendChild(err);
    els.doctorBody.appendChild(errWrap);
  }

  if (!doc) {
    const row = el("div", "ledger-row");
    if (state.doctorBusy) {
      const sk = el("div", "skeleton-stack");
      sk.setAttribute("aria-hidden", "true");
      sk.append(
        el("div", "skeleton-bar skeleton-w-40"),
        el("div", "skeleton-bar skeleton-w-100"),
        el("div", "skeleton-bar skeleton-w-80")
      );
      row.appendChild(sk);
    } else {
      row.appendChild(
        el(
          "p",
          "field-hint",
          "No readiness check has run yet. Click Re-check to inspect this host."
        )
      );
    }
    els.doctorBody.appendChild(row);
    return;
  }

  const checks = (doc.checks || []).map((c) => humanizeCheck(c, doc.checks));

  const meter = el("div", "readiness-meter");
  meter.appendChild(
    el("strong", "tabular", `${sum.okCount} of ${sum.totalChecks} passed`)
  );
  const segWrap = el("div", "meter-segments");
  segWrap.setAttribute("aria-hidden", "true");
  for (const check of checks) {
    const segClass =
      check.status === "ok"
        ? "meter-seg seg-ok"
        : check.status === "warn"
          ? "meter-seg seg-warn"
          : "meter-seg seg-fail";
    segWrap.appendChild(el("span", segClass));
  }
  meter.appendChild(segWrap);
  if (!sum.engineOk) {
    meter.appendChild(
      el(
        "span",
        "field-hint",
        "Build image unlocks once Docker or Podman is running."
      )
    );
  }
  els.doctorBody.appendChild(meter);

  const list = el("ul", "check-table");
  for (const check of checks) {
    const isOpen = state.openChecks.has(check.name);
    const fam =
      check.status === "ok"
        ? "ready"
        : check.status === "warn"
          ? "working"
          : "failed";
    const badgeLabel =
      check.status === "ok" ? "Ready" : check.status === "warn" ? "Note" : "Failed";

    const item = el("li", isOpen ? "check-item is-open" : "check-item");
    const trigger = el("button", "check-trigger");
    trigger.type = "button";
    trigger.setAttribute("aria-expanded", String(isOpen));
    trigger.addEventListener("click", () => {
      if (state.openChecks.has(check.name)) {
        state.openChecks.delete(check.name);
      } else {
        state.openChecks.add(check.name);
      }
      renderDoctor();
    });

    const chev = el("span", "check-chev");
    chev.appendChild(iconNode("chevron"));
    trigger.append(
      makeBadge(fam, badgeLabel, false),
      el("span", "check-name-col", check.label),
      el("span", "check-summary-col", check.summary),
      chev
    );
    item.appendChild(trigger);

    if (isOpen) {
      const drawer = el("div", "check-drawer");
      if (check.remedy) {
        const rem = el("div", "check-remedy");
        rem.appendChild(el("strong", null, "Next step: "));
        rem.appendChild(document.createTextNode(check.remedy));
        drawer.appendChild(rem);
      }
      const head = el("div", "check-drawer-head");
      const rawLabel = el("span", "kv-label");
      rawLabel.appendChild(document.createTextNode("Raw diagnostic ("));
      rawLabel.appendChild(el("span", "mono", check.name));
      rawLabel.appendChild(document.createTextNode(")"));
      head.append(rawLabel, makeCopyButton("Copy", check.detail));
      drawer.appendChild(head);
      drawer.appendChild(el("pre", "check-raw mono", check.detail));
      item.appendChild(drawer);
    }

    list.appendChild(item);
  }
  els.doctorBody.appendChild(list);

  let summaryText = "Capacity: unknown";
  if (doc.capacity !== null && doc.capacity !== undefined && doc.resources) {
    const memGib = Math.floor(doc.resources.memoryBytes / GIB);
    const diskGib = Math.floor(doc.resources.freeDiskBytes / GIB);
    const sessWord = doc.capacity === 1 ? "session" : "sessions";
    summaryText = `Reported capacity: ${doc.capacity} ${sessWord} (${doc.resources.cores} cores, ${memGib} GiB memory, ${diskGib} GiB free disk · ${doc.cpus} CPUs and ${doc.memoryGib} GiB per session)`;
  }
  els.doctorBody.appendChild(el("div", "doctor-summary-bar", summaryText));
}

function renderSettingsInstrumentAndControls() {
  const { values } = readDraftSettingsFromInputs();
  const clientErrs = validateClientSettings();
  const mergedErrs = { ...state.serverFieldErrors, ...clientErrs };
  const hasErr = Object.keys(mergedErrs).length > 0;
  const dirty = state.snapshot ? isSettingsDirty() : false;

  const doc = state.doctorReport;
  const cap = doc && doc.resources ? computeCapacity(values, doc.resources) : null;

  // Update field chips & validation states in place without touching focused input values.
  const fieldSpecs = [
    {
      key: "capacity",
      input: els.inputCapacity,
      chip: els.chipCapacity,
      errNode: document.getElementById("error-capacity"),
      hintId: "hint-capacity",
      isSet: values.capacity !== null,
      autoLabel: cap ? `Auto (${cap.autoCapacity})` : "Auto",
    },
    {
      key: "cpusPerSession",
      input: els.inputCpus,
      chip: els.chipCpus,
      errNode: document.getElementById("error-cpusPerSession"),
      hintId: "hint-cpusPerSession",
      isSet: values.cpusPerSession !== null,
      autoLabel: "Default (2.0)",
    },
    {
      key: "memoryGibPerSession",
      input: els.inputMemory,
      chip: els.chipMemory,
      errNode: document.getElementById("error-memoryGibPerSession"),
      hintId: "hint-memoryGibPerSession",
      isSet: values.memoryGibPerSession !== null,
      autoLabel: "Default (3 GiB)",
    },
    {
      key: "mountPaths",
      input: els.inputMountPaths,
      chip: els.chipMountPaths,
      errNode: document.getElementById("error-mountPaths"),
      hintId: "hint-mountPaths",
      isSet: Boolean(values.mountPaths),
      autoLabel: "Auto",
    },
  ];

  for (const spec of fieldSpecs) {
    spec.chip.textContent = spec.isSet ? "Override" : spec.autoLabel;
    spec.chip.className = spec.isSet ? "chip chip-override" : "chip";
    const errMsg = mergedErrs[spec.key];
    if (errMsg) {
      spec.input.setAttribute("aria-invalid", "true");
      spec.input.setAttribute("aria-describedby", `${spec.hintId} error-${spec.key}`);
      spec.errNode.textContent = errMsg;
      spec.errNode.classList.remove("hidden");
      spec.errNode.setAttribute("role", "alert");
    } else {
      spec.input.removeAttribute("aria-invalid");
      spec.input.setAttribute("aria-describedby", spec.hintId);
      spec.errNode.textContent = "";
      spec.errNode.classList.add("hidden");
      spec.errNode.removeAttribute("role");
    }
  }

  if (cap) {
    els.capacityInstrument.classList.remove("hidden");
    els.capFigure.textContent = `${cap.effective} concurrent session${cap.effective === 1 ? "" : "s"}`;
    const capFam = cap.exceedsAuto ? "failed" : cap.isOverride ? "working" : "ready";
    const capText = cap.exceedsAuto
      ? `Exceeds auto (${cap.autoCapacity})`
      : cap.isOverride
        ? `Manual override (auto: ${cap.autoCapacity})`
        : `Auto · Limited by ${cap.bottleneck}`;
    setBadge(els.capStatusBadge, capFam, capText, false);

    const cpuBottleneck = cap.bottleneck === "CPU cores" && !cap.isOverride;
    els.barCardCpu.classList.toggle("is-bottleneck", cpuBottleneck);
    els.barLimitCpu.classList.toggle("hidden", !cpuBottleneck);
    els.barTitleCpu.textContent = `CPU (${cap.cores} cores)`;
    els.barFitsCpu.textContent = `fits ${cap.byCores}`;
    els.barProgCpu.value = cap.cpuUsagePct;
    els.barProgCpu.classList.toggle("is-over", cap.effective * cap.cpus > cap.cores);
    els.barSubCpu.textContent = `${cap.effective * cap.cpus} / ${cap.cores} cores at full load`;

    const ramBottleneck = cap.bottleneck === "Host memory" && !cap.isOverride;
    els.barCardRam.classList.toggle("is-bottleneck", ramBottleneck);
    els.barLimitRam.classList.toggle("hidden", !ramBottleneck);
    els.barTitleRam.textContent = `RAM (${cap.usableMemGib} GiB usable)`;
    els.barFitsRam.textContent = `fits ${cap.byMemory}`;
    els.barProgRam.value = cap.memUsagePct;
    els.barProgRam.classList.toggle(
      "is-over",
      cap.effective * cap.memGib > cap.usableMemGib
    );
    els.barSubRam.textContent = `${cap.effective * cap.memGib} / ${cap.usableMemGib} GiB (4 GiB reserved)`;

    const diskBottleneck = cap.bottleneck === "Free disk" && !cap.isOverride;
    els.barCardDisk.classList.toggle("is-bottleneck", diskBottleneck);
    els.barLimitDisk.classList.toggle("hidden", !diskBottleneck);
    els.barTitleDisk.textContent = `Disk (${cap.freeDiskGib} GiB free)`;
    els.barFitsDisk.textContent = `fits ${cap.byDisk}`;
    els.barProgDisk.value = cap.diskUsagePct;
    els.barProgDisk.classList.toggle(
      "is-over",
      cap.effective * DISK_PER_SESSION_GIB > cap.freeDiskGib
    );
    els.barSubDisk.textContent = `${cap.effective * DISK_PER_SESSION_GIB} / ${cap.freeDiskGib} GiB (10 GiB/session)`;

    els.inputCapacity.placeholder = `auto (${cap.autoCapacity})`;

    const activePreset =
      values.capacity === null && values.cpusPerSession === null && values.memoryGibPerSession === null
        ? "auto"
        : values.capacity === null && values.cpusPerSession === 2 && values.memoryGibPerSession === 4
          ? "balanced"
          : values.capacity === null && values.cpusPerSession === 4 && values.memoryGibPerSession === 8
            ? "heavy"
            : null;
    for (const btn of els.presetButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.preset === activePreset));
    }
  } else {
    els.capacityInstrument.classList.add("hidden");
  }

  els.settingsDiscardBtn.classList.toggle("hidden", !dirty || state.settingsBusy);
  els.settingsSaveBtn.disabled = state.settingsBusy || !dirty || hasErr;
  els.settingsResetBtn.disabled = state.settingsBusy;
  els.settingsSaveBtn.className = dirty && !hasErr ? "btn btn-primary btn-sm" : "btn btn-sm";
  els.settingsSaveBtn.textContent = state.settingsBusy
    ? "Saving…"
    : dirty
      ? "Save changes"
      : "Saved";

  els.settingsCliPreview.textContent = buildCliPreview(values);

  if (state.settingsFeedback) {
    els.settingsFeedback.textContent = state.settingsFeedback;
    els.settingsFeedback.className = state.settingsFeedbackIsError
      ? "error-banner stack-gap-top"
      : "info-banner stack-gap-top";
    els.settingsFeedback.setAttribute(
      "role",
      state.settingsFeedbackIsError ? "alert" : "status"
    );
  } else {
    els.settingsFeedback.textContent = "";
    els.settingsFeedback.className = "hidden";
    els.settingsFeedback.setAttribute("role", "status");
  }

  renderChromeAndTabs();
}

function populateSettingsForm(settings) {
  if (!state.dirtySettingsFields.has("capacity")) {
    els.inputCapacity.value =
      settings.capacity !== null && settings.capacity !== undefined
        ? String(settings.capacity)
        : "";
  }
  if (!state.dirtySettingsFields.has("cpusPerSession")) {
    els.inputCpus.value =
      settings.cpusPerSession !== null && settings.cpusPerSession !== undefined
        ? String(settings.cpusPerSession)
        : "";
  }
  if (!state.dirtySettingsFields.has("memoryGibPerSession")) {
    els.inputMemory.value =
      settings.memoryGibPerSession !== null &&
      settings.memoryGibPerSession !== undefined
        ? String(settings.memoryGibPerSession)
        : "";
  }
  if (!state.dirtySettingsFields.has("mountPaths")) {
    els.inputMountPaths.value = settings.mountPaths || "";
  }
}

function renderService(snap) {
  const svc = snap.service;
  const sum = summarizeStatus(snap, state.doctorReport);
  els.tabPanels.service.setAttribute("aria-busy", String(state.serviceBusy));

  const combinedWarnings = [];
  const seenWarnings = new Set();
  for (const list of [svc.warnings, state.serviceWarnings]) {
    if (Array.isArray(list)) {
      for (const warning of list) {
        if (warning && !seenWarnings.has(warning)) {
          seenWarnings.add(warning);
          combinedWarnings.push(warning);
        }
      }
    }
  }

  const renderKey = JSON.stringify([
    svc.supported,
    svc.installed,
    svc.running,
    svc.detail || null,
    svc.binaryPath || null,
    combinedWarnings,
    state.serviceBusy,
    state.serviceError,
    snap.settingsPath,
    snap.dataDir,
  ]);
  if (state.serviceRenderKey === renderKey) {
    return;
  }
  state.serviceRenderKey = renderKey;

  els.serviceActions.replaceChildren();
  els.serviceBody.replaceChildren();

  if (svc.supported && svc.installed) {
    if (svc.running) {
      const restartBtn = el("button", "btn btn-sm");
      restartBtn.type = "button";
      restartBtn.disabled = state.serviceBusy;
      restartBtn.append(iconNode("refresh"), el("span", null, "Restart"));
      restartBtn.addEventListener("click", () => onServiceAction("restart"));

      const stopBtn = el("button", "btn btn-sm");
      stopBtn.type = "button";
      stopBtn.disabled = state.serviceBusy;
      stopBtn.append(iconNode("stop"), el("span", null, "Stop"));
      stopBtn.addEventListener("click", () => onServiceAction("stop"));

      els.serviceActions.append(restartBtn, stopBtn);
    } else {
      const startBtn = el("button", "btn btn-primary btn-sm");
      startBtn.type = "button";
      startBtn.disabled = state.serviceBusy;
      startBtn.append(iconNode("play"), el("span", null, "Start"));
      startBtn.addEventListener("click", () => onServiceAction("start"));
      els.serviceActions.appendChild(startBtn);
    }
  }

  const controlRow = el("div", "ledger-row");
  const topRow = el("div", "service-top-row");

  const switchLabel = el("label", "switch-row");
  const checkbox = el("input", "switch-input");
  checkbox.type = "checkbox";
  checkbox.checked = Boolean(svc.installed);
  checkbox.disabled = !svc.supported || state.serviceBusy;
  checkbox.addEventListener("change", () => {
    onServiceAction(checkbox.checked ? "install" : "uninstall");
  });
  const track = el("span", "switch-track");
  track.setAttribute("aria-hidden", "true");
  const labelText = el("span");
  labelText.appendChild(
    el("strong", null, "Run quietly in background and start on login")
  );
  switchLabel.append(checkbox, track, labelText);

  topRow.append(
    switchLabel,
    makeBadge(sum.serviceBadge.family, sum.serviceBadge.text, true)
  );
  controlRow.appendChild(topRow);

  const detailTrimmed = (svc.detail || "").trim();
  const detailDuplicatesBadge =
    detailTrimmed.toLowerCase() === sum.serviceBadge.text.toLowerCase();
  if (detailTrimmed && !detailDuplicatesBadge) {
    controlRow.appendChild(el("p", "field-hint service-detail-indent", detailTrimmed));
  }

  for (const warning of combinedWarnings) {
    const notice = el("div", "info-banner stack-gap-top", warning);
    notice.setAttribute("role", "status");
    controlRow.appendChild(notice);
  }

  if (state.serviceError) {
    const err = el("div", "error-banner stack-gap-top", state.serviceError);
    err.setAttribute("role", "alert");
    controlRow.appendChild(err);
  }

  els.serviceBody.appendChild(controlRow);

  const pathsRow = el("div", "ledger-row");
  pathsRow.appendChild(el("h3", "subsection-heading", "Local Paths & Provenance"));

  const pathItems = [
    { label: "Settings file", value: snap.settingsPath },
    { label: "Data directory", value: snap.dataDir },
  ];
  if (svc.binaryPath) {
    pathItems.push({ label: "Service binary", value: svc.binaryPath });
  }
  for (const item of pathItems) {
    const row = el("div", "path-row");
    const left = el("div");
    left.appendChild(el("div", "kv-label", item.label));
    left.appendChild(el("div", "mono path-text", item.value));
    row.append(left, makeCopyButton("Copy", item.value));
    pathsRow.appendChild(row);
  }
  els.serviceBody.appendChild(pathsRow);
}

function renderAll(snap) {
  renderConnection(snap);
  renderService(snap);
  renderDoctor();

  populateSettingsForm(snap.settings || {});
  if (snap.settingsError && state.dirtySettingsFields.size === 0) {
    state.settingsFeedback = snap.settingsError;
    state.settingsFeedbackIsError = true;
  }
  renderSettingsInstrumentAndControls();
}

async function refreshState() {
  if (state.shuttingDown) {
    return;
  }
  try {
    const snap = await apiFetch("/api/state");
    state.csrfToken = snap.csrfToken;
    state.snapshot = snap;
    showGlobalBanner(null, false);
    renderAll(snap);
  } catch (err) {
    if (err.status === 401) {
      showGlobalBanner(
        "Session expired. Restart factory-runner ui for a fresh link.",
        true,
        "factory-runner ui"
      );
    } else {
      showGlobalBanner(err.message || "Could not reach runner UI server.", true);
    }
  }
}

async function runDoctor(build) {
  if (state.doctorBusy) {
    return;
  }
  state.doctorBusy = true;
  state.doctorBuilding = Boolean(build);
  state.doctorError = null;
  renderDoctor();
  renderChromeAndTabs();
  try {
    state.doctorReport = await apiFetch("/api/doctor", {
      method: "POST",
      body: JSON.stringify({ build: Boolean(build) }),
    });
    if (!state.autoExpandedFailure && state.doctorReport && Array.isArray(state.doctorReport.checks)) {
      const firstFail = state.doctorReport.checks.find((c) => c.status === "fail");
      if (firstFail) {
        state.openChecks.add(firstFail.name);
      }
      state.autoExpandedFailure = true;
    }
  } catch (err) {
    state.doctorError = err.message || "Doctor check failed.";
  } finally {
    state.doctorBusy = false;
    state.doctorBuilding = false;
    renderDoctor();
    renderSettingsInstrumentAndControls();
  }
}

async function onPairSubmit(event) {
  event.preventDefault();
  if (state.pairBusy) {
    return;
  }
  const ticket = state.ticketDraft.trim();
  if (!ticket) {
    state.pairError = "Paste a pairing ticket before connecting.";
    renderConnection(state.snapshot);
    return;
  }
  const name = state.nameDraft.trim();
  state.pairBusy = true;
  state.pairError = null;
  state.pairNotice = null;
  renderConnection(state.snapshot);

  try {
    const payload = name ? { ticket, name } : { ticket };
    await apiFetch("/api/pair", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.ticketDraft = "";
    state.nameDraft = "";
    await refreshState();
  } catch (err) {
    state.pairError = err.message || "Pairing failed.";
  } finally {
    state.pairBusy = false;
    if (state.snapshot) {
      renderConnection(state.snapshot);
      renderChromeAndTabs();
    }
  }
}

async function onUnpairConfirm() {
  if (state.pairBusy) {
    return;
  }
  state.pairBusy = true;
  state.pairError = null;
  state.pairNotice = null;
  renderConnection(state.snapshot);
  try {
    const result = await apiFetch("/api/unpair", {
      method: "POST",
      body: JSON.stringify({}),
    });
    state.pairConfirmUnpair = false;
    if (result && result.wasPaired && !result.notifiedFactory) {
      state.pairNotice =
        "Unpaired locally. Software Factory could not be reached — remove this runner in Settings › Runners if it still appears.";
    } else if (result && result.wasPaired) {
      state.pairNotice = "Runner unpaired locally and Software Factory was notified.";
    }
    await refreshState();
  } catch (err) {
    state.pairError = err.message || "Unpair failed.";
  } finally {
    state.pairBusy = false;
    if (state.snapshot) {
      renderConnection(state.snapshot);
      renderChromeAndTabs();
    }
  }
}

async function onServiceAction(action) {
  if (state.serviceBusy) {
    return;
  }
  state.serviceBusy = true;
  state.serviceError = null;
  state.serviceWarnings = [];
  if (state.snapshot) {
    renderService(state.snapshot);
  }
  try {
    const result = await apiFetch("/api/service", {
      method: "POST",
      body: JSON.stringify({ action }),
    });
    if (result && Array.isArray(result.warnings)) {
      state.serviceWarnings = result.warnings.filter(Boolean);
    }
    await refreshState();
  } catch (err) {
    state.serviceError = err.message || `Service action "${action}" failed.`;
    await refreshState();
  } finally {
    state.serviceBusy = false;
    if (state.snapshot) {
      renderService(state.snapshot);
      renderChromeAndTabs();
    }
  }
}

function parseOptionalInt(inputEl, field) {
  if (inputEl.validity && inputEl.validity.badInput) {
    return { ok: false, field, message: "Must be a whole number." };
  }
  const trimmed = inputEl.value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0) {
    return { ok: false, field, message: "Must be a whole number." };
  }
  return { ok: true, value: num };
}

function parseOptionalFloat(inputEl, field) {
  if (inputEl.validity && inputEl.validity.badInput) {
    return { ok: false, field, message: "Must be a valid number." };
  }
  const trimmed = inputEl.value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, field, message: "Must be a valid number." };
  }
  return { ok: true, value: num };
}

async function onSettingsSave(event) {
  event.preventDefault();
  if (state.settingsBusy) {
    return;
  }
  state.serverFieldErrors = {};
  state.settingsFeedback = null;
  state.settingsFeedbackIsError = false;

  const clientErrs = validateClientSettings();
  if (Object.keys(clientErrs).length > 0) {
    renderSettingsInstrumentAndControls();
    return;
  }

  const { parsed } = readDraftSettingsFromInputs();
  const patch = {};
  if (state.dirtySettingsFields.has("capacity")) {
    patch.capacity = parsed.cap.value;
  }
  if (state.dirtySettingsFields.has("cpusPerSession")) {
    patch.cpusPerSession = parsed.cpus.value;
  }
  if (state.dirtySettingsFields.has("memoryGibPerSession")) {
    patch.memoryGibPerSession = parsed.mem.value;
  }
  if (state.dirtySettingsFields.has("mountPaths")) {
    patch.mountPaths = parsed.mount;
  }

  if (Object.keys(patch).length === 0) {
    state.settingsFeedback = "No changes to save.";
    state.settingsFeedbackIsError = false;
    renderSettingsInstrumentAndControls();
    return;
  }

  const submittedValues = {
    capacity: els.inputCapacity.value,
    cpusPerSession: els.inputCpus.value,
    memoryGibPerSession: els.inputMemory.value,
    mountPaths: els.inputMountPaths.value,
  };
  const submittedInputs = {
    capacity: els.inputCapacity,
    cpusPerSession: els.inputCpus,
    memoryGibPerSession: els.inputMemory,
    mountPaths: els.inputMountPaths,
  };
  const submittedFields = Object.keys(patch);

  state.settingsBusy = true;
  renderSettingsInstrumentAndControls();

  try {
    const result = await apiFetch("/api/settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    });
    for (const field of submittedFields) {
      if (submittedInputs[field].value === submittedValues[field]) {
        state.dirtySettingsFields.delete(field);
      }
    }
    state.settingsFeedback = result.reloaded
      ? "Saved and reloaded running daemon."
      : "Saved to settings.json.";
    state.settingsFeedbackIsError = false;
    await refreshState();
  } catch (err) {
    if (err.data && err.data.field) {
      state.serverFieldErrors[err.data.field] = err.data.problem || err.message;
    } else {
      state.settingsFeedback = err.message || "Could not save settings.";
      state.settingsFeedbackIsError = true;
    }
  } finally {
    state.settingsBusy = false;
    renderSettingsInstrumentAndControls();
  }
}

function onSettingsDiscard() {
  if (state.settingsBusy || !state.snapshot) {
    return;
  }
  state.dirtySettingsFields.clear();
  state.serverFieldErrors = {};
  state.settingsFeedback = null;
  state.settingsFeedbackIsError = false;
  populateSettingsForm(state.snapshot.settings || {});
  renderSettingsInstrumentAndControls();
}

async function onSettingsReset() {
  if (state.settingsBusy) {
    return;
  }
  state.serverFieldErrors = {};
  state.settingsFeedback = null;
  state.settingsFeedbackIsError = false;

  const settingsInputs = [
    els.inputCapacity,
    els.inputCpus,
    els.inputMemory,
    els.inputMountPaths,
  ];
  state.settingsBusy = true;
  for (const input of settingsInputs) {
    input.disabled = true;
  }
  renderSettingsInstrumentAndControls();

  try {
    const result = await apiFetch("/api/settings/reset", {
      method: "POST",
      body: JSON.stringify({}),
    });
    state.dirtySettingsFields.clear();
    state.settingsFeedback = result.reloaded
      ? "Reset to defaults and reloaded running daemon."
      : "Reset to defaults.";
    state.settingsFeedbackIsError = false;
    await refreshState();
  } catch (err) {
    state.settingsFeedback = err.message || "Could not reset settings.";
    state.settingsFeedbackIsError = true;
  } finally {
    state.settingsBusy = false;
    for (const input of settingsInputs) {
      input.disabled = false;
    }
    renderSettingsInstrumentAndControls();
  }
}

function applyPreset(presetName) {
  const presets = {
    auto: { capacity: "", cpusPerSession: "", memoryGibPerSession: "" },
    balanced: { capacity: "", cpusPerSession: "2", memoryGibPerSession: "4" },
    heavy: { capacity: "", cpusPerSession: "4", memoryGibPerSession: "8" },
  };
  const chosen = presets[presetName];
  if (!chosen) {
    return;
  }
  els.inputCapacity.value = chosen.capacity;
  els.inputCpus.value = chosen.cpusPerSession;
  els.inputMemory.value = chosen.memoryGibPerSession;
  state.dirtySettingsFields.add("capacity");
  state.dirtySettingsFields.add("cpusPerSession");
  state.dirtySettingsFields.add("memoryGibPerSession");
  state.serverFieldErrors = {};
  state.settingsFeedback = null;
  renderSettingsInstrumentAndControls();
}

async function onShutdown() {
  if (state.shuttingDown) {
    return;
  }
  state.shuttingDown = true;
  els.shutdownBtn.disabled = true;
  try {
    await apiFetch("/api/shutdown", {
      method: "POST",
      body: JSON.stringify({}),
    });
    showGlobalBanner(
      "Runner UI server stopped. The background service (if running) continues undisturbed. You can close this tab.",
      false
    );
  } catch (err) {
    state.shuttingDown = false;
    els.shutdownBtn.disabled = false;
    showGlobalBanner(err.message || "Could not stop UI server.", true);
  }
}

function wireEvents() {
  for (const btn of els.tabButtons) {
    btn.addEventListener("click", () => selectTab(btn.dataset.tab, false));
    btn.addEventListener("keydown", (e) => {
      const idx = TAB_ORDER.indexOf(btn.dataset.tab);
      if (e.key === "ArrowRight") {
        e.preventDefault();
        selectTab(TAB_ORDER[(idx + 1) % TAB_ORDER.length], true);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        selectTab(TAB_ORDER[(idx + TAB_ORDER.length - 1) % TAB_ORDER.length], true);
      } else if (e.key === "Home") {
        e.preventDefault();
        selectTab(TAB_ORDER[0], true);
      } else if (e.key === "End") {
        e.preventDefault();
        selectTab(TAB_ORDER[TAB_ORDER.length - 1], true);
      }
    });
  }

  window.addEventListener("hashchange", () => {
    const hashTab = window.location.hash.replace(/^#/, "").toLowerCase();
    if (TAB_ORDER.includes(hashTab) && hashTab !== state.activeTab) {
      selectTab(hashTab, false);
    }
  });

  els.doctorRecheckBtn.addEventListener("click", () => runDoctor(false));
  els.doctorBuildBtn.addEventListener("click", () => runDoctor(true));
  els.settingsForm.addEventListener("submit", onSettingsSave);
  els.settingsDiscardBtn.addEventListener("click", onSettingsDiscard);
  els.settingsResetBtn.addEventListener("click", onSettingsReset);
  els.shutdownBtn.addEventListener("click", onShutdown);

  for (const btn of document.querySelectorAll("[data-preset]")) {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  }

  els.copyCliBtn.addEventListener("click", () => {
    const cmd = els.settingsCliPreview.textContent || "";
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmd).catch(() => {});
    }
    els.copyCliBtn.classList.add("copied");
    els.copyCliBtn.replaceChildren(iconNode("check"), el("span", null, "Copied"));
    window.setTimeout(() => {
      els.copyCliBtn.classList.remove("copied");
      els.copyCliBtn.replaceChildren(iconNode("copy"), el("span", null, "Copy CLI"));
    }, 1500);
  });

  for (const [field, input] of [
    ["capacity", els.inputCapacity],
    ["cpusPerSession", els.inputCpus],
    ["memoryGibPerSession", els.inputMemory],
    ["mountPaths", els.inputMountPaths],
  ]) {
    const onChange = () => {
      state.dirtySettingsFields.add(field);
      delete state.serverFieldErrors[field];
      state.settingsFeedback = null;
      renderSettingsInstrumentAndControls();
    };
    input.addEventListener("input", onChange);
    input.addEventListener("change", onChange);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !state.shuttingDown) {
      refreshState();
    }
  });
}

function bootstrapSessionToken() {
  const meta = document.querySelector('meta[name="sf-runner-session"]');
  const initialHash = window.location.hash;
  if (meta) {
    const token = (meta.getAttribute("content") || "").trim();
    meta.remove();
    if (token) {
      state.sessionToken = token;
      try {
        window.sessionStorage.setItem(SESSION_STORAGE_KEY, token);
      } catch {
        // Keep token in page memory if sessionStorage is restricted.
      }
    }
    if (window.location.pathname !== "/" || window.location.search) {
      window.history.replaceState(null, "", `/${initialHash}`);
    }
    return;
  }
  try {
    const stored = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (stored) {
      state.sessionToken = stored;
    }
  } catch {
    // Unauthenticated shell; refreshState will display the restart banner.
  }
}

async function boot() {
  bootstrapSessionToken();
  wireEvents();

  const initialHash = window.location.hash.replace(/^#/, "").toLowerCase();
  if (TAB_ORDER.includes(initialHash)) {
    selectTab(initialHash, false);
  }

  await refreshState();
  if (state.csrfToken) {
    runDoctor(false);
  }
  window.setInterval(() => {
    if (document.visibilityState === "visible" && !state.shuttingDown) {
      refreshState();
    }
  }, POLL_INTERVAL_MS);
}

boot();
