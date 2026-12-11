const POLL_INTERVAL_MS = 4000;
const SESSION_STORAGE_KEY = "sf_runner_ui_session";

const state = {
  sessionToken: null,
  csrfToken: null,
  snapshot: null,
  doctorReport: null,
  doctorBusy: false,
  doctorError: null,
  pairBusy: false,
  pairError: null,
  pairNotice: null,
  pairConfirmUnpair: false,
  serviceBusy: false,
  serviceError: null,
  serviceWarnings: [],
  dirtySettingsFields: new Set(),
  settingsBusy: false,
  shuttingDown: false,
  ticketDraft: "",
  nameDraft: "",
  unpairedRenderKey: null,
};

const els = {
  version: document.getElementById("runner-version"),
  statusPill: document.getElementById("status-pill"),
  shutdownBtn: document.getElementById("btn-shutdown"),
  globalBanner: document.getElementById("global-banner"),
  connectionMeta: document.getElementById("connection-meta"),
  connectionBody: document.getElementById("connection-body"),
  serviceActions: document.getElementById("service-actions"),
  serviceBody: document.getElementById("service-body"),
  doctorBody: document.getElementById("doctor-body"),
  doctorRecheckBtn: document.getElementById("btn-doctor-recheck"),
  doctorBuildBtn: document.getElementById("btn-doctor-build"),
  settingsPath: document.getElementById("settings-path"),
  settingsForm: document.getElementById("settings-form"),
  settingsResetBtn: document.getElementById("btn-settings-reset"),
  settingsSaveBtn: document.getElementById("btn-settings-save"),
  settingsFeedback: document.getElementById("settings-feedback"),
  inputCapacity: document.getElementById("input-capacity"),
  inputCpus: document.getElementById("input-cpus"),
  inputMemory: document.getElementById("input-memory"),
  inputMountPaths: document.getElementById("input-mount-paths"),
  dataDir: document.getElementById("data-dir"),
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

function showGlobalBanner(message, isError) {
  if (!message) {
    els.globalBanner.classList.add("hidden");
    els.globalBanner.textContent = "";
    return;
  }
  els.globalBanner.textContent = message;
  els.globalBanner.className = isError ? "banner banner-error" : "banner";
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

function renderStatusPill(snap) {
  els.statusPill.replaceChildren();
  const dot = el("span", "status-dot");
  const serviceLabel = !snap.service.supported
    ? "Service unsupported"
    : snap.service.running
      ? "Service running"
      : snap.service.installed
        ? "Service stopped"
        : "Service not installed";

  let pairLabel = "Not paired";
  if (snap.pairing) {
    if (snap.pairing.state === "pending_claim") {
      pairLabel = "Claim pending";
      dot.classList.add("status-dot-attention");
    } else if (snap.pairing.state === "needs_copilot") {
      pairLabel = "Copilot approval needed";
      dot.classList.add("status-dot-attention");
    } else if (snap.daemon && snap.daemon.running && snap.daemon.snapshot) {
      const linkState = snap.daemon.snapshot.state;
      if (linkState === "connected") {
        pairLabel = "Connected";
        dot.classList.add("status-dot-ok");
      } else if (linkState === "update_required" || linkState === "error") {
        pairLabel = linkState === "update_required" ? "Update required" : "Link error";
        dot.classList.add("status-dot-error");
      } else {
        pairLabel = `Paired (${linkState})`;
      }
    } else {
      pairLabel = "Paired (daemon stopped)";
    }
  }

  els.statusPill.appendChild(dot);
  els.statusPill.appendChild(
    document.createTextNode(`${serviceLabel} · ${pairLabel}`)
  );
}

function renderConnection(snap) {
  els.connectionMeta.textContent = snap.keyBackend
    ? `Key store: ${snap.keyBackend}`
    : "";

  if (!snap.pairing) {
    state.pairConfirmUnpair = false;
    const renderKey = JSON.stringify([
      state.pairBusy,
      state.pairError,
      state.pairNotice,
      snap.pairingError || null,
      snap.keyStoreError || null,
      snap.defaultRunnerName || null,
    ]);
    if (
      state.unpairedRenderKey === renderKey &&
      document.getElementById("input-ticket")
    ) {
      return;
    }
    state.unpairedRenderKey = renderKey;
    els.connectionBody.replaceChildren();

    if (state.pairNotice) {
      els.connectionBody.appendChild(
        el("div", "question-banner", state.pairNotice)
      );
    }

    const intro = el(
      "p",
      "meta-text",
      "Paste a pairing ticket from Software Factory (Settings › Runners):"
    );
    els.connectionBody.appendChild(intro);

    const form = el("form", "pair-form");
    form.addEventListener("submit", onPairSubmit);

    const ticketGroup = el("div", "field-group");
    const ticketLabel = el("label", null, "Pairing ticket");
    ticketLabel.setAttribute("for", "input-ticket");
    const ticketInput = el("input", "mono-input");
    ticketInput.id = "input-ticket";
    ticketInput.type = "text";
    ticketInput.autocomplete = "off";
    ticketInput.spellcheck = false;
    ticketInput.placeholder = "sf-pair-1....";
    ticketInput.value = state.ticketDraft;
    ticketInput.disabled = state.pairBusy;
    ticketInput.addEventListener("input", (e) => {
      state.ticketDraft = e.target.value;
    });
    ticketGroup.appendChild(ticketLabel);
    ticketGroup.appendChild(ticketInput);

    const nameGroup = el("div", "field-group");
    const nameLabel = el("label", null, "Runner name");
    nameLabel.setAttribute("for", "input-runner-name");
    const nameInput = el("input");
    nameInput.id = "input-runner-name";
    nameInput.type = "text";
    nameInput.placeholder = snap.defaultRunnerName || "factory-runner";
    nameInput.value = state.nameDraft;
    nameInput.disabled = state.pairBusy;
    nameInput.addEventListener("input", (e) => {
      state.nameDraft = e.target.value;
    });
    nameGroup.appendChild(nameLabel);
    nameGroup.appendChild(nameInput);

    const submitBtn = el(
      "button",
      "btn btn-primary",
      state.pairBusy ? "Connecting…" : "Connect runner"
    );
    submitBtn.type = "submit";
    submitBtn.disabled = state.pairBusy;

    form.appendChild(ticketGroup);
    form.appendChild(nameGroup);
    form.appendChild(submitBtn);
    els.connectionBody.appendChild(form);

    if (snap.pairingError) {
      els.connectionBody.appendChild(el("div", "error-banner", snap.pairingError));
    }
    if (snap.keyStoreError) {
      els.connectionBody.appendChild(el("div", "error-banner", snap.keyStoreError));
    }
    if (state.pairError) {
      els.connectionBody.appendChild(el("div", "error-banner", state.pairError));
    }
    return;
  }

  state.unpairedRenderKey = null;
  els.connectionBody.replaceChildren();

  if (snap.pairing.state === "pending_claim") {
    const amber = el(
      "div",
      "question-banner",
      `Pairing claim to "${snap.pairing.instanceName}" timed out after sending — the background runner will reconcile automatically on connect, or click Unpair to reset.`
    );
    els.connectionBody.appendChild(amber);
  } else if (snap.pairing.state === "needs_copilot") {
    const amber = el(
      "div",
      "question-banner",
      `Connected to "${snap.pairing.instanceName}" — finish approving Copilot for this runner in Software Factory (Settings › Runners).`
    );
    els.connectionBody.appendChild(amber);
  }

  const headerRow = el("div", "record-row");
  const summary = el(
    "div",
    null,
    `Paired with ${snap.pairing.instanceName} as "${snap.pairing.runnerName}"`
  );
  headerRow.appendChild(summary);

  const controls = el("div", "action-group");
  if (!state.pairConfirmUnpair) {
    const unpairBtn = el("button", "btn btn-danger", "Unpair");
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
      "btn btn-destructive",
      state.pairBusy ? "Unpairing…" : "Confirm unpair"
    );
    confirmBtn.type = "button";
    confirmBtn.disabled = state.pairBusy;
    confirmBtn.addEventListener("click", onUnpairConfirm);

    const cancelBtn = el("button", "btn btn-secondary", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.disabled = state.pairBusy;
    cancelBtn.addEventListener("click", () => {
      state.pairConfirmUnpair = false;
      renderConnection(state.snapshot);
    });
    controls.appendChild(confirmBtn);
    controls.appendChild(cancelBtn);
  }
  headerRow.appendChild(controls);
  els.connectionBody.appendChild(headerRow);

  const kv = el("div", "kv-list");
  if (snap.publicKeyId) {
    const item = el("span", "kv-item");
    item.appendChild(el("span", "kv-label", "Key"));
    item.appendChild(el("span", "meta-chip mono", snap.publicKeyId));
    kv.appendChild(item);
  }

  const daemonStatusItem = el("span", "kv-item");
  daemonStatusItem.appendChild(el("span", "kv-label", "Link"));
  if (snap.daemon && snap.daemon.running && snap.daemon.snapshot) {
    const ds = snap.daemon.snapshot;
    const parts = [ds.state];
    if (ds.path) {
      parts.push(ds.path);
    }
    if (ds.capacity !== null && ds.capacity !== undefined) {
      parts.push(`capacity ${ds.capacity}`);
    }
    daemonStatusItem.appendChild(el("span", "tabular", parts.join(" · ")));
  } else {
    daemonStatusItem.appendChild(
      el("span", null, "Daemon stopped (start the background service or run `factory-runner run`)")
    );
  }
  kv.appendChild(daemonStatusItem);

  if (
    snap.daemon &&
    snap.daemon.snapshot &&
    snap.daemon.snapshot.lastHeartbeatAt
  ) {
    const hb = el("span", "kv-item");
    hb.appendChild(el("span", "kv-label", "Last heartbeat"));
    hb.appendChild(el("span", "mono", snap.daemon.snapshot.lastHeartbeatAt));
    kv.appendChild(hb);
  }

  els.connectionBody.appendChild(kv);

  if (snap.daemon && snap.daemon.snapshot && snap.daemon.snapshot.lastError) {
    els.connectionBody.appendChild(
      el("div", "error-banner", snap.daemon.snapshot.lastError)
    );
  }
  if (snap.keyStoreError) {
    els.connectionBody.appendChild(el("div", "error-banner", snap.keyStoreError));
  }
  if (state.pairError) {
    els.connectionBody.appendChild(el("div", "error-banner", state.pairError));
  }
}

function renderService(snap) {
  const svc = snap.service;
  els.serviceActions.replaceChildren();
  els.serviceBody.replaceChildren();

  if (svc.supported && svc.installed) {
    if (svc.running) {
      const restartBtn = el("button", "btn btn-secondary", "Restart");
      restartBtn.type = "button";
      restartBtn.disabled = state.serviceBusy;
      restartBtn.addEventListener("click", () => onServiceAction("restart"));

      const stopBtn = el("button", "btn btn-secondary", "Stop");
      stopBtn.type = "button";
      stopBtn.disabled = state.serviceBusy;
      stopBtn.addEventListener("click", () => onServiceAction("stop"));

      els.serviceActions.appendChild(restartBtn);
      els.serviceActions.appendChild(stopBtn);
    } else {
      const startBtn = el("button", "btn btn-primary", "Start");
      startBtn.type = "button";
      startBtn.disabled = state.serviceBusy;
      startBtn.addEventListener("click", () => onServiceAction("start"));
      els.serviceActions.appendChild(startBtn);
    }
  }

  const topRow = el("div", "record-row");
  const toggleLabel = el("label", "service-toggle");
  const checkbox = el("input");
  checkbox.type = "checkbox";
  checkbox.checked = Boolean(svc.installed);
  checkbox.disabled = !svc.supported || state.serviceBusy;
  checkbox.addEventListener("change", () => {
    onServiceAction(checkbox.checked ? "install" : "uninstall");
  });
  toggleLabel.appendChild(checkbox);
  toggleLabel.appendChild(
    document.createTextNode("Run quietly in background and start on login")
  );
  topRow.appendChild(toggleLabel);

  const statusText = !svc.supported
    ? "Status: Unsupported"
    : svc.running
      ? "Status: Running"
      : svc.installed
        ? "Status: Stopped"
        : "Status: Not installed";
  topRow.appendChild(el("span", "meta-text", statusText));
  els.serviceBody.appendChild(topRow);

  if (svc.detail) {
    const detailRow = el("div", "kv-list");
    const detailItem = el("span", "kv-item");
    detailItem.appendChild(el("span", "kv-label", "Detail"));
    detailItem.appendChild(el("span", null, svc.detail));
    detailRow.appendChild(detailItem);

    if (svc.binaryPath) {
      const binItem = el("span", "kv-item");
      binItem.appendChild(el("span", "kv-label", "Binary"));
      binItem.appendChild(el("span", "meta-chip mono", svc.binaryPath));
      detailRow.appendChild(binItem);
    }
    els.serviceBody.appendChild(detailRow);
  }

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
  for (const warning of combinedWarnings) {
    els.serviceBody.appendChild(el("div", "notice-strip", warning));
  }

  if (state.serviceError) {
    els.serviceBody.appendChild(el("div", "error-banner", state.serviceError));
  }
}

function renderDoctor() {
  els.doctorBody.replaceChildren();
  els.doctorRecheckBtn.disabled = state.doctorBusy;
  els.doctorBuildBtn.disabled = state.doctorBusy;
  els.doctorRecheckBtn.textContent = state.doctorBusy ? "Checking…" : "Re-check";

  const imageCheck =
    state.doctorReport &&
    Array.isArray(state.doctorReport.checks) &&
    state.doctorReport.checks.find((c) => c.name === "image");
  const needsBuild = imageCheck && imageCheck.status !== "ok";
  els.doctorBuildBtn.className = needsBuild
    ? "btn btn-primary"
    : "btn btn-secondary";

  if (state.doctorError) {
    els.doctorBody.appendChild(el("div", "error-banner", state.doctorError));
  }

  if (!state.doctorReport) {
    const msg = state.doctorBusy
      ? "Running host readiness checks…"
      : "No readiness check has run yet. Click Re-check to inspect this host.";
    els.doctorBody.appendChild(el("p", "meta-text", msg));
    return;
  }

  const list = el("ul", "check-list");
  for (const check of state.doctorReport.checks || []) {
    const row = el("li", "check-row");
    const badgeClass =
      check.status === "ok"
        ? "check-badge check-badge-ok"
        : check.status === "warn"
          ? "check-badge check-badge-warn"
          : "check-badge check-badge-fail";
    row.appendChild(el("span", badgeClass, check.status));
    row.appendChild(el("span", "check-name", check.name));
    row.appendChild(el("span", "check-detail", check.detail));
    list.appendChild(row);
  }
  els.doctorBody.appendChild(list);

  const r = state.doctorReport;
  let summaryText = "Capacity: unknown";
  if (r.capacity !== null && r.capacity !== undefined && r.resources) {
    const gib = 1024 * 1024 * 1024;
    const memGib = Math.floor(r.resources.memoryBytes / gib);
    const diskGib = Math.floor(r.resources.freeDiskBytes / gib);
    const sessWord = r.capacity === 1 ? "session" : "sessions";
    summaryText = `Capacity: ${r.capacity} ${sessWord} (${r.resources.cores} cores, ${memGib} GiB memory, ${diskGib} GiB free disk; ${r.cpus} CPUs and ${r.memoryGib} GiB per session)`;
  }
  els.doctorBody.appendChild(el("div", "doctor-summary", summaryText));
}

function clearSettingsErrors() {
  for (const field of [
    "capacity",
    "cpusPerSession",
    "memoryGibPerSession",
    "mountPaths",
  ]) {
    const errNode = document.getElementById(`error-${field}`);
    if (errNode) {
      errNode.textContent = "";
    }
  }
  for (const input of [
    els.inputCapacity,
    els.inputCpus,
    els.inputMemory,
    els.inputMountPaths,
  ]) {
    input.classList.remove("input-invalid");
  }
}

function setFieldError(field, message) {
  const errNode = document.getElementById(`error-${field}`);
  if (errNode) {
    errNode.textContent = message;
  }
  const inputMap = {
    capacity: els.inputCapacity,
    cpusPerSession: els.inputCpus,
    memoryGibPerSession: els.inputMemory,
    mountPaths: els.inputMountPaths,
  };
  if (inputMap[field]) {
    inputMap[field].classList.add("input-invalid");
  }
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

function renderAll(snap) {
  els.version.textContent = `v${snap.version}`;
  els.settingsPath.textContent = snap.settingsPath;
  els.dataDir.textContent = snap.dataDir;

  renderStatusPill(snap);
  renderConnection(snap);
  renderService(snap);
  renderDoctor();

  populateSettingsForm(snap.settings || {});
  if (snap.settingsError && state.dirtySettingsFields.size === 0) {
    els.settingsFeedback.textContent = snap.settingsError;
    els.settingsFeedback.className = "feedback-line is-error";
  }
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
        "Session expired. Restart `factory-runner ui` for a fresh link.",
        true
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
  state.doctorError = null;
  if (build) {
    els.doctorBuildBtn.textContent = "Building image…";
  }
  renderDoctor();
  try {
    state.doctorReport = await apiFetch("/api/doctor", {
      method: "POST",
      body: JSON.stringify({ build: Boolean(build) }),
    });
  } catch (err) {
    state.doctorError = err.message || "Doctor check failed.";
  } finally {
    state.doctorBusy = false;
    els.doctorBuildBtn.textContent = "Build image";
    renderDoctor();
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
    }
    await refreshState();
  } catch (err) {
    state.pairError = err.message || "Unpair failed.";
  } finally {
    state.pairBusy = false;
    if (state.snapshot) {
      renderConnection(state.snapshot);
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
    }
  }
}

function parseOptionalInt(inputEl, field) {
  if (inputEl.validity && inputEl.validity.badInput) {
    return { ok: false, field, message: "must be a whole number" };
  }
  const trimmed = inputEl.value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0) {
    return { ok: false, field, message: "must be a whole number" };
  }
  return { ok: true, value: num };
}

function parseOptionalFloat(inputEl, field) {
  if (inputEl.validity && inputEl.validity.badInput) {
    return { ok: false, field, message: "must be a valid number" };
  }
  const trimmed = inputEl.value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, field, message: "must be a valid number" };
  }
  return { ok: true, value: num };
}

async function onSettingsSave(event) {
  event.preventDefault();
  if (state.settingsBusy) {
    return;
  }
  clearSettingsErrors();
  els.settingsFeedback.textContent = "";
  els.settingsFeedback.className = "feedback-line";

  const patch = {};
  let clientInvalid = false;

  if (state.dirtySettingsFields.has("capacity")) {
    const cap = parseOptionalInt(els.inputCapacity, "capacity");
    if (!cap.ok) {
      setFieldError(cap.field, cap.message);
      clientInvalid = true;
    } else {
      patch.capacity = cap.value;
    }
  }
  if (state.dirtySettingsFields.has("cpusPerSession")) {
    const cpus = parseOptionalFloat(els.inputCpus, "cpusPerSession");
    if (!cpus.ok) {
      setFieldError(cpus.field, cpus.message);
      clientInvalid = true;
    } else {
      patch.cpusPerSession = cpus.value;
    }
  }
  if (state.dirtySettingsFields.has("memoryGibPerSession")) {
    const mem = parseOptionalInt(els.inputMemory, "memoryGibPerSession");
    if (!mem.ok) {
      setFieldError(mem.field, mem.message);
      clientInvalid = true;
    } else {
      patch.memoryGibPerSession = mem.value;
    }
  }
  if (state.dirtySettingsFields.has("mountPaths")) {
    patch.mountPaths = els.inputMountPaths.value || null;
  }

  if (clientInvalid) {
    return;
  }
  if (Object.keys(patch).length === 0) {
    els.settingsFeedback.textContent = "No changes to save.";
    els.settingsFeedback.className = "feedback-line";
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
  els.settingsSaveBtn.disabled = true;
  els.settingsResetBtn.disabled = true;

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
    els.settingsFeedback.textContent = result.reloaded
      ? "Saved and reloaded running daemon."
      : "Saved to settings.json.";
    els.settingsFeedback.className = "feedback-line";
    await refreshState();
  } catch (err) {
    if (err.data && err.data.field) {
      setFieldError(err.data.field, err.data.problem || err.message);
    } else {
      els.settingsFeedback.textContent = err.message || "Could not save settings.";
      els.settingsFeedback.className = "feedback-line is-error";
    }
  } finally {
    state.settingsBusy = false;
    els.settingsSaveBtn.disabled = false;
    els.settingsResetBtn.disabled = false;
  }
}

async function onSettingsReset() {
  if (state.settingsBusy) {
    return;
  }
  clearSettingsErrors();
  const settingsInputs = [
    els.inputCapacity,
    els.inputCpus,
    els.inputMemory,
    els.inputMountPaths,
  ];
  state.settingsBusy = true;
  els.settingsSaveBtn.disabled = true;
  els.settingsResetBtn.disabled = true;
  for (const input of settingsInputs) {
    input.disabled = true;
  }
  try {
    const result = await apiFetch("/api/settings/reset", {
      method: "POST",
      body: JSON.stringify({}),
    });
    state.dirtySettingsFields.clear();
    els.settingsFeedback.textContent = result.reloaded
      ? "Reset to defaults and reloaded running daemon."
      : "Reset to defaults.";
    els.settingsFeedback.className = "feedback-line";
    await refreshState();
  } catch (err) {
    els.settingsFeedback.textContent = err.message || "Could not reset settings.";
    els.settingsFeedback.className = "feedback-line is-error";
  } finally {
    state.settingsBusy = false;
    els.settingsSaveBtn.disabled = false;
    els.settingsResetBtn.disabled = false;
    for (const input of settingsInputs) {
      input.disabled = false;
    }
  }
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
  els.doctorRecheckBtn.addEventListener("click", () => runDoctor(false));
  els.doctorBuildBtn.addEventListener("click", () => runDoctor(true));
  els.settingsForm.addEventListener("submit", onSettingsSave);
  els.settingsResetBtn.addEventListener("click", onSettingsReset);
  els.shutdownBtn.addEventListener("click", onShutdown);

  for (const [field, input] of [
    ["capacity", els.inputCapacity],
    ["cpusPerSession", els.inputCpus],
    ["memoryGibPerSession", els.inputMemory],
    ["mountPaths", els.inputMountPaths],
  ]) {
    input.addEventListener("input", () => {
      state.dirtySettingsFields.add(field);
    });
    input.addEventListener("change", () => {
      state.dirtySettingsFields.add(field);
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !state.shuttingDown) {
      refreshState();
    }
  });
}

function bootstrapSessionToken() {
  const meta = document.querySelector('meta[name="sf-runner-session"]');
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
      window.history.replaceState(null, "", "/");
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
  await refreshState();
  if (state.csrfToken) {
    runDoctor(false);
  }
  setInterval(() => {
    if (document.visibilityState === "visible" && !state.shuttingDown) {
      refreshState();
    }
  }, POLL_INTERVAL_MS);
}

boot();
