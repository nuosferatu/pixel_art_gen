const ORIGINAL_VIEW = "original";
const TAB_STATE_KEY = "pixel_art_gen_tab_state";

const DEFAULT_TARGET_SIZES = [
  { width: 16, height: 16 },
  { width: 32, height: 32 },
  { width: 64, height: 64 },
  { width: 16, height: 32 },
  { width: 32, height: 64 },
  { width: 32, height: 16 },
  { width: 64, height: 32 },
];

const pixelatingIds = new Set();

const state = {
  shapes: [],
  targetSizes: DEFAULT_TARGET_SIZES,
  models: [],
  sessions: [],
  maxReferenceImages: 16,
  page: "home",
  session: null,
  sessionMeta: {},
  entries: [],
  currentId: null,
  // 修改时额外携带的其他版本（不含当前图片）和初始输入图。
  referenceIds: new Set(),
  selectedInputIds: new Set(),
  uploads: { generate: [], edit: [] },
  loading: null,
  pendingSession: null,
  pendingEntry: null,
  hydrated: false,
  busy: false,
};

let saveStateTimer = null;
let activeMenuSession = null;
let dialogResolver = null;

function autoResizeDialogInput() {
  const inputEl = el("dialog-input");
  inputEl.style.height = "auto";
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 140)}px`;
}

function showDialog({
  title,
  message = "",
  inputValue = null,
  placeholder = "",
  okLabel = "OK",
  danger = false,
}) {
  if (dialogResolver) {
    dialogResolver(null);
    dialogResolver = null;
  }
  el("dialog-title").textContent = title;
  const msgEl = el("dialog-message");
  msgEl.textContent = message;
  msgEl.hidden = !message;

  const inputEl = el("dialog-input");
  const isPrompt = inputValue !== null;
  inputEl.hidden = !isPrompt;
  if (isPrompt) {
    inputEl.value = inputValue;
    inputEl.placeholder = placeholder;
  }

  const okBtn = el("dialog-ok");
  okBtn.textContent = okLabel;
  okBtn.className = danger ? "inline-button danger-pill" : "inline-button primary-pill";

  el("dialog-modal").hidden = false;
  if (isPrompt) {
    autoResizeDialogInput();
    inputEl.focus();
    inputEl.select();
  }
  return new Promise((resolve) => {
    dialogResolver = resolve;
  });
}

function closeDialog(accepted) {
  const modal = el("dialog-modal");
  if (modal.hidden) {
    return;
  }
  const inputEl = el("dialog-input");
  const isPrompt = !inputEl.hidden;
  modal.hidden = true;
  if (dialogResolver) {
    const resolve = dialogResolver;
    dialogResolver = null;
    if (!accepted) {
      resolve(null);
    } else {
      resolve(isPrompt ? inputEl.value.replace(/\s*\n+\s*/g, " ") : true);
    }
  }
}

const el = (id) => document.getElementById(id);

function currentEntry() {
  return state.entries.find((entry) => entry.id === state.currentId) || null;
}

function entryNumber(entryId) {
  return state.entries.findIndex((entry) => entry.id === entryId) + 1;
}

function checkedValue(name) {
  const checked = document.querySelector(`input[name="${name}"]:checked`);
  return checked ? checked.value : null;
}

function setStatus(message, isError = false) {
  const status = el("status");
  status.textContent = message;
  status.classList.toggle("error", isError);
}

function rootGenerateEntry() {
  return state.entries.find((entry) => entry.kind === "generate") || state.entries[0] || null;
}

function sessionInputs() {
  const root = rootGenerateEntry();
  return (root && root.input_images) || [];
}

function setBusy(busy) {
  state.busy = busy;
  el("generate-button").disabled = busy;
  el("header-new-session").disabled = busy;
  el("edit-button").disabled = busy || !currentEntry();
  el("instruction").disabled = busy;
  el("edit-files").disabled = busy;
  const editComposer = document.querySelector(".edit-composer");
  if (editComposer) {
    editComposer.classList.toggle("is-disabled", busy);
  }
  renderEditAttachments();
}

function buildUiStatePayload() {
  return {
    page: state.page,
    session: state.session,
    current_id: state.currentId,
    view: checkedValue("view") || ORIGINAL_VIEW,
    reference_ids: editReferenceIds(),
    input_ids: selectedInputItems().map((item) => item.id),
    instruction: el("instruction").value,
    subject: el("subject").value,
    shape_id: checkedValue("shape"),
    model: el("model-select").value,
  };
}

function readTabState() {
  try {
    const raw = window.sessionStorage.getItem(TAB_STATE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeTabState(payload) {
  try {
    window.sessionStorage.setItem(TAB_STATE_KEY, payload);
  } catch {
    // 忽略无痕模式或存储配额异常。
  }
}

function flushUiState(useBeacon = false) {
  if (saveStateTimer) {
    window.clearTimeout(saveStateTimer);
    saveStateTimer = null;
  }
  if (!state.hydrated || state.loading) {
    return;
  }
  const payload = JSON.stringify(buildUiStatePayload());
  writeTabState(payload);
  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon("/api/state", new Blob([payload], { type: "application/json" }));
    return;
  }
  fetch("/api/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
  }).catch(() => {});
}

function persistUiState(immediate = false) {
  if (!state.hydrated || state.loading) {
    return;
  }
  if (immediate) {
    flushUiState(false);
    return;
  }
  if (saveStateTimer) {
    window.clearTimeout(saveStateTimer);
  }
  saveStateTimer = window.setTimeout(() => flushUiState(false), 300);
}

function updateHeaderSessionTitle() {
  const nameEl = el("session-name");
  const centerBtn = el("header-center");
  const displayName =
    (state.pendingSession && state.pendingSession.title) ||
    (state.sessionMeta && state.sessionMeta.title) ||
    state.session ||
    "";
  nameEl.textContent = displayName;
  centerBtn.title = displayName ? `${displayName} · Click for session info` : "Session info";
  centerBtn.disabled = !state.session && !state.pendingSession;
}

function setPage(page) {
  const canOpenEditor = state.entries.length > 0 || Boolean(state.loading);
  state.page = page === "editor" && canOpenEditor ? "editor" : "home";
  const main = document.querySelector("main");
  main.classList.toggle("home", state.page === "home");
  main.classList.toggle("editor", state.page === "editor");
  const inEditor = state.page === "editor";
  const showHeaderCenter = inEditor && (Boolean(state.session) || Boolean(state.pendingSession));
  el("header-center").hidden = !showHeaderCenter;
  el("header-new-session").hidden = !inEditor;
  updateHeaderSessionTitle();
  setHistoryDrawer(false);
  if (inEditor) {
    if (!state.busy) {
      el("instruction").focus();
    }
  } else {
    el("subject").focus();
  }
}

function closeSessionMenu() {
  el("session-menu").hidden = true;
  activeMenuSession = null;
}

function openSessionMenu(item, anchorOrEvent) {
  const menu = el("session-menu");
  const isPointer = anchorOrEvent && typeof anchorOrEvent.clientX === "number";
  if (!isPointer && !menu.hidden && activeMenuSession && activeMenuSession.session === item.session) {
    closeSessionMenu();
    return;
  }
  activeMenuSession = item;
  el("session-menu-pin").textContent = item.pinned ? "Unpin" : "Pin";
  menu.hidden = false;

  const menuHeight = menu.offsetHeight || 152;
  const menuWidth = menu.offsetWidth || 150;
  let top;
  let left;
  if (isPointer) {
    top = anchorOrEvent.clientY;
    left = anchorOrEvent.clientX + 4;
  } else {
    const rect = anchorOrEvent.getBoundingClientRect();
    top = rect.top;
    left = rect.right + 6;
  }
  if (top + menuHeight > window.innerHeight - 12) {
    top = Math.max(12, window.innerHeight - menuHeight - 12);
  }
  left = Math.min(window.innerWidth - menuWidth - 12, Math.max(12, left));
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
}

function inferShapeLabel(shapeId, shapeLabel, sizeText) {
  if (shapeLabel) {
    return shapeLabel;
  }
  if (shapeId) {
    const matched = state.shapes.find((item) => item.id === shapeId);
    return matched ? matched.label : shapeId;
  }
  if (sizeText) {
    const matched = state.shapes.find((item) => item.output_size === sizeText);
    if (matched) {
      return matched.label;
    }
    const [w, h] = sizeText.split("x").map(Number);
    if (w && h) {
      const gcd = (a, b) => (b ? gcd(b, a % b) : a);
      const g = gcd(w, h);
      return `${w / g}:${h / g}`;
    }
  }
  return "";
}

function createSessionRow(item) {
  const row = document.createElement("li");
  row.classList.toggle("active", item.session === state.session && state.page === "editor");
  row.title = item.session;
  row.addEventListener("click", () => openSession(item.session));
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openSessionMenu(item, event);
  });

  if (item.thumbnail) {
    const thumb = document.createElement("img");
    thumb.src = item.thumbnail;
    thumb.alt = "";
    row.append(thumb);
  }

  const meta = document.createElement("div");
  meta.className = "session-meta";

  const titleRow = document.createElement("div");
  titleRow.className = "session-title-row";
  if (item.pinned) {
    const pin = document.createElement("span");
    pin.className = "session-pin-badge";
    pin.title = "Pinned";
    pin.innerHTML =
      '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">' +
      '<path d="M16 3l5 5-2 2-2-1-4 4 1 4-2 2-4-4-5 5-1-1 5-5-4-4 2-2 4 1 4-4-1-2 2-2z"></path></svg>';
    titleRow.append(pin);
  }
  const title = document.createElement("div");
  title.className = "session-title";
  title.textContent = item.title;
  titleRow.append(title);

  const subParts = [];
  if (item.created_at) {
    subParts.push(item.created_at);
  }
  const ratioText = inferShapeLabel(item.shape_id, item.shape_label, item.size);
  if (ratioText) {
    subParts.push(ratioText);
  }
  const sub = document.createElement("div");
  sub.className = "session-sub";
  sub.textContent = subParts.join(" · ");

  meta.append(titleRow);
  if (sub.textContent) {
    meta.append(sub);
  }

  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "icon-button session-more";
  moreBtn.title = "More actions";
  moreBtn.setAttribute("aria-label", `Actions for ${item.title}`);
  moreBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">' +
    '<circle cx="12" cy="5" r="1.7"></circle>' +
    '<circle cx="12" cy="12" r="1.7"></circle>' +
    '<circle cx="12" cy="19" r="1.7"></circle></svg>';
  moreBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    openSessionMenu(item, moreBtn);
  });

  row.append(meta, moreBtn);
  return row;
}

function createSessionGroupHeader(label, withDivider = false) {
  const header = document.createElement("li");
  header.className = "session-group-label";
  if (withDivider) {
    header.classList.add("with-divider");
  }
  header.textContent = label;
  return header;
}

function renderSessionList() {
  const list = el("session-list");
  list.replaceChildren();
  if (state.sessions.length === 0) {
    list.append(createSessionGroupHeader("Recent"));
    const empty = document.createElement("li");
    empty.className = "session-empty-item";
    empty.textContent = "No history yet.";
    list.append(empty);
    return;
  }
  const pinned = state.sessions.filter((item) => item.pinned);
  const recent = state.sessions.filter((item) => !item.pinned);

  if (pinned.length > 0) {
    list.append(createSessionGroupHeader("Pinned"));
    pinned.forEach((item) => list.append(createSessionRow(item)));
  }
  if (recent.length > 0) {
    list.append(createSessionGroupHeader("Recent", pinned.length > 0));
    recent.forEach((item) => list.append(createSessionRow(item)));
  }
}

async function togglePinSession(item) {
  if (state.busy || !item) {
    return;
  }
  closeSessionMenu();
  try {
    const result = await requestJson("/api/session/pin", {
      session: item.session,
      pinned: !item.pinned,
    });
    if (item.session === state.session) {
      state.sessionMeta = result.meta || {};
    }
    await refreshSessions();
    setStatus("");
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function renameSession(item) {
  if (state.busy || !item) {
    return;
  }
  closeSessionMenu();
  const nextTitle = await showDialog({
    title: "Rename session",
    inputValue: item.custom_title || item.title || "",
    placeholder: item.session,
    okLabel: "Save",
  });
  if (nextTitle === null) {
    return;
  }
  try {
    const result = await requestJson("/api/session/rename", {
      session: item.session,
      title: nextTitle,
    });
    if (item.session === state.session) {
      state.sessionMeta = result.meta || {};
      updateHeaderSessionTitle();
    }
    await refreshSessions();
    setStatus("");
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function deleteSessionByName(sessionName, displayTitle = "") {
  if (state.busy || !sessionName) {
    return;
  }
  closeSessionMenu();
  const label = displayTitle || sessionName;
  const confirmed = await showDialog({
    title: "Delete session?",
    message: `Delete "${label}" and all its generated images? This cannot be undone.`,
    okLabel: "Delete",
    danger: true,
  });
  if (!confirmed) {
    return;
  }
  setBusy(true);
  try {
    await requestJson("/api/session/delete", { session: sessionName });
    if (sessionName === state.session) {
      state.session = null;
      state.sessionMeta = {};
      state.entries = [];
      state.referenceIds.clear();
      state.selectedInputIds.clear();
      state.uploads.edit = [];
      el("instruction").value = "";
      renderUploads("edit");
      selectEntry(null);
      setPage("home");
      setHistoryDrawer(false);
    }
    await refreshSessions();
    setStatus("");
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    setBusy(false);
  }
}

async function refreshSessions() {
  try {
    const data = await requestJson("/api/sessions");
    state.sessions = data.sessions || [];
    renderSessionList();
  } catch (error) {
    setStatus(`Failed to load history: ${error.message}`, true);
  }
}

function setHistoryDrawer(open) {
  const show = Boolean(open);
  closeSessionMenu();
  const drawer = el("history-drawer");
  const backdrop = el("history-backdrop");
  drawer.classList.toggle("open", show);
  backdrop.classList.toggle("open", show);
  drawer.setAttribute("aria-hidden", String(!show));
  backdrop.setAttribute("aria-hidden", String(!show));
  if (show) {
    renderSessionList();
    refreshSessions();
  }
}

async function openSession(sessionName) {
  if (state.busy) {
    return;
  }
  setHistoryDrawer(false);
  try {
    const data = await requestJson(`/api/history?session=${encodeURIComponent(sessionName)}`);
    state.session = data.session;
    state.sessionMeta = data.meta || {};
    state.entries = data.entries || [];
    state.referenceIds.clear();
    state.selectedInputIds.clear();
    state.uploads.edit = [];
    el("instruction").value = "";
    renderUploads("edit");
    const last = state.entries[state.entries.length - 1];
    selectEntry(last ? last.id : null, ORIGINAL_VIEW);
    setPage("editor");
    renderSessionList();
    persistUiState(true);
    setStatus("");
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function requestJson(url, body) {
  const options = body
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    : {};
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || `Request failed (HTTP ${response.status})`);
  }
  return data;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

// 上传的参考图分两组：generate 用于生成，edit 用于修改。
// 每一项是 { name, dataUrl, checked }，只有勾选的才会随请求发送。
const UPLOAD_GROUPS = {
  generate: { input: "generate-files", list: "generate-uploads" },
  edit: { input: "edit-files", list: "edit-uploads" },
};

function checkedUploads(group) {
  return state.uploads[group].filter((upload) => upload.checked);
}

// 把新选的文件追加到这一组里，默认勾选。
async function addUploads(group) {
  const input = el(UPLOAD_GROUPS[group].input);
  try {
    const files = Array.from(input.files);
    const dataUrls = await Promise.all(files.map(readFileAsDataUrl));
    files.forEach((file, index) => {
      state.uploads[group].push({ name: file.name, dataUrl: dataUrls[index], checked: true });
    });
  } catch (error) {
    setStatus(error.message, true);
  }
  // 清空选择框，这样再次选择同一个文件也能触发 change。
  input.value = "";
  renderUploads(group);
}

function openImageModal(src, caption = "") {
  const modal = el("image-modal");
  el("modal-image").src = src;
  el("modal-caption").textContent = caption;
  modal.hidden = false;
}

function closeImageModal() {
  const modal = el("image-modal");
  if (modal.hidden) {
    return;
  }
  modal.hidden = true;
  el("modal-image").src = "";
  el("modal-caption").textContent = "";
}

function createUploadTile({ src, name, checked, readonly = false, onToggle, onRemove }) {
  const item = document.createElement("li");
  item.className = "upload-tile";
  item.classList.toggle("unchecked", !readonly && !checked);
  item.title = name;

  const thumbnail = document.createElement("img");
  thumbnail.src = src;
  thumbnail.alt = name;
  thumbnail.addEventListener("click", () => openImageModal(src, name));
  item.append(thumbnail);

  if (!readonly) {
    const checkboxWrap = document.createElement("label");
    checkboxWrap.className = "tile-check";
    checkboxWrap.title = "Include as reference";
    checkboxWrap.addEventListener("click", (event) => event.stopPropagation());
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = checked;
    checkbox.addEventListener("change", () => {
      item.classList.toggle("unchecked", !checkbox.checked);
      if (onToggle) {
        onToggle(checkbox.checked);
      }
    });
    checkboxWrap.append(checkbox);
    item.append(checkboxWrap);
  }

  if (onRemove) {
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "tile-remove";
    removeBtn.title = "Remove image";
    removeBtn.setAttribute("aria-label", `Remove ${name}`);
    removeBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" ' +
      'stroke-width="2.4" stroke-linecap="round" aria-hidden="true">' +
      '<path d="M18 6L6 18"></path><path d="M6 6l12 12"></path></svg>';
    removeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      onRemove();
    });
    item.append(removeBtn);
  }

  return item;
}

// 首页和编辑页上传的参考图统一在各自会话框顶部以正方形缩略图展示。
function renderUploads(group) {
  if (group === "edit") {
    renderEditAttachments();
    return;
  }
  const list = el(UPLOAD_GROUPS.generate.list);
  list.replaceChildren();
  state.uploads.generate.forEach((upload, index) => {
    list.append(
      createUploadTile({
        src: upload.dataUrl,
        name: upload.name,
        checked: upload.checked,
        onToggle: (checked) => {
          upload.checked = checked;
        },
        onRemove: () => {
          state.uploads.generate.splice(index, 1);
          renderUploads("generate");
        },
      })
    );
  });
}

// 编辑页会话框内的参考图列表：先展示已保存的初始上传图，再展示本次额外上传的图。
function renderEditAttachments() {
  const list = el("edit-uploads");
  list.replaceChildren();
  const pending = state.pendingSession;
  const inputs = pending ? pending.inputs : sessionInputs();

  inputs.forEach((inputItem) => {
    const isChecked = pending ? true : state.selectedInputIds.has(inputItem.id);
    list.append(
      createUploadTile({
        src: inputItem.url,
        name: inputItem.name,
        checked: isChecked,
        readonly: Boolean(pending) || state.busy,
        onToggle: (checked) => {
          if (checked) {
            state.selectedInputIds.add(inputItem.id);
          } else {
            state.selectedInputIds.delete(inputItem.id);
          }
          renderReferenceSummary();
          persistUiState(true);
        },
      })
    );
  });

  state.uploads.edit.forEach((upload, index) => {
    list.append(
      createUploadTile({
        src: upload.dataUrl,
        name: upload.name,
        checked: upload.checked,
        readonly: state.busy,
        onToggle: (checked) => {
          upload.checked = checked;
          renderReferenceSummary();
        },
        onRemove: state.busy
          ? null
          : () => {
              state.uploads.edit.splice(index, 1);
              renderEditAttachments();
            },
      })
    );
  });

  renderReferenceSummary();
}

function uncheckUploads(group) {
  state.uploads[group].forEach((upload) => {
    upload.checked = false;
  });
  renderUploads(group);
}

function renderRadios(container, name, options, selectedValue, onChange) {
  container.replaceChildren();
  const hasSelected = options.some((option) => option.value === selectedValue);
  options.forEach((option, index) => {
    const label = document.createElement("label");
    if (option.tooltip) {
      label.dataset.tooltip = option.tooltip;
    }
    const input = document.createElement("input");
    input.type = "radio";
    input.name = name;
    input.value = option.value;
    input.checked = hasSelected ? option.value === selectedValue : index === 0;
    if (onChange) {
      input.addEventListener("change", onChange);
    }
    label.append(input, option.text);
    container.append(label);
  });
}

function renderShapeOptions(selectedShapeId = null) {
  renderRadios(
    el("shape-options"),
    "shape",
    state.shapes.map((shape) => ({
      value: shape.id,
      text: shape.label,
    })),
    selectedShapeId,
    () => persistUiState(true)
  );
}

// 视图选项：原图，加上这张图已有的各个像素图。尽量保留之前的选择。
function renderViewOptions(entry, preferredView = null) {
  const options = [{ value: ORIGINAL_VIEW, text: "Original" }];
  Object.keys(entry.pixels || {}).forEach((name) => {
    options.push({ value: name, text: name.replace("x", "×") });
  });
  renderRadios(
    el("view-options"),
    "view",
    options,
    preferredView || checkedValue("view"),
    () => {
      renderViewer();
      persistUiState(true);
    }
  );
}

// 当前选中的视图对应的图片地址和下载文件名。
function selectedView(entry) {
  const view = checkedValue("view") || ORIGINAL_VIEW;
  const pixelUrl = (entry.pixels || {})[view];
  if (pixelUrl) {
    return { isPixel: true, name: view, url: pixelUrl, filename: `${entry.id}_${view}.png` };
  }
  return {
    isPixel: false,
    name: ORIGINAL_VIEW,
    url: entry.image,
    filename: `${entry.id}_original.png`,
  };
}

function entryImageCount(entry) {
  if (!entry) {
    return 0;
  }
  const uploads = entry.upload_count || 0;
  if (entry.kind === "edit") {
    return 1 + (entry.reference_ids || []).length + (entry.input_ids || []).length + uploads;
  }
  return uploads;
}

// 在 Version Info 弹窗底部渲染当前版本的 token 用量和发送图片数。
function renderVersionUsage(entry) {
  const container = el("info-usage-list");
  container.replaceChildren();
  const usage = entry && entry.usage;
  const count = (value) => (typeof value === "number" ? value.toLocaleString() : "—");
  const imagesSent = entryImageCount(entry);

  const items = [];
  if (usage) {
    const inputDetails = usage.input_tokens_details || {};
    const parts = [];
    if (typeof inputDetails.text_tokens === "number") {
      parts.push(`text ${count(inputDetails.text_tokens)}`);
    }
    if (typeof inputDetails.image_tokens === "number" && inputDetails.image_tokens > 0) {
      parts.push(`image ${count(inputDetails.image_tokens)}`);
    }
    const inputText =
      parts.length > 0 ? `${count(usage.input_tokens)} (${parts.join(", ")})` : count(usage.input_tokens);
    items.push(
      { label: "Total tokens", value: count(usage.total_tokens) },
      { label: "Input", value: inputText },
      { label: "Output", value: count(usage.output_tokens) },
      { label: "Images sent", value: `${imagesSent} / ${state.maxReferenceImages}` }
    );
  } else {
    items.push(
      { label: "Token usage", value: "Not recorded" },
      { label: "Images sent", value: `${imagesSent} / ${state.maxReferenceImages}` }
    );
  }

  items.forEach(({ label, value }) => {
    const item = document.createElement("div");
    item.className = "info-usage-item";
    const labelEl = document.createElement("span");
    labelEl.className = "info-usage-label";
    labelEl.textContent = label;
    const valueEl = document.createElement("span");
    valueEl.className = "info-usage-value";
    valueEl.textContent = value;
    item.append(labelEl, valueEl);
    container.append(item);
  });
}

function formatIdTimestamp(id) {
  if (typeof id !== "string" || id.length < 15 || id[8] !== "-") {
    return "";
  }
  const datePart = id.slice(0, 8);
  const timePart = id.slice(9, 15);
  if (!/^\d{8}$/.test(datePart) || !/^\d{6}$/.test(timePart)) {
    return "";
  }
  return (
    `${datePart.slice(0, 4)}-${datePart.slice(4, 6)}-${datePart.slice(6, 8)} ` +
    `${timePart.slice(0, 2)}:${timePart.slice(2, 4)}`
  );
}

function openSessionInfoModal(targetItem = null) {
  const list = el("session-info-list");
  list.replaceChildren();

  let sessionName = null;
  let customTitle = "";
  let name = "—";
  let model = "—";
  let ratio = "—";
  let versions = "0";
  let createdAt = "—";
  let updatedAt = "—";

  if (targetItem) {
    const latestItem = state.sessions.find((s) => s.session === targetItem.session) || targetItem;
    sessionName = latestItem.session;
    customTitle = latestItem.custom_title || "";
    name = latestItem.title || latestItem.session || "—";
    model = latestItem.model || "—";
    ratio = inferShapeLabel(latestItem.shape_id, latestItem.shape_label, latestItem.size) || "—";
    versions = typeof latestItem.count === "number" ? String(latestItem.count) : "—";
    createdAt = latestItem.created_at || formatIdTimestamp(latestItem.session) || "—";
    updatedAt = latestItem.updated_at || createdAt;
  } else {
    const pending = state.pendingSession;
    const root = rootGenerateEntry();
    const first = state.entries[0];
    const latest = state.entries[state.entries.length - 1];
    sessionName = state.session;
    customTitle = (state.sessionMeta && state.sessionMeta.title) || "";
    name =
      (pending && pending.title) ||
      (state.sessionMeta && state.sessionMeta.title) ||
      state.session ||
      "—";
    model = (pending && pending.model) || (root && root.model) || "—";
    ratio =
      (pending && pending.shapeLabel) ||
      (root
        ? inferShapeLabel(root.shape_id, root.shape_label, root.output_size || root.actual_size)
        : "") ||
      "—";
    versions = String(state.entries.length);
    createdAt = formatIdTimestamp((first && first.id) || state.session) || "—";
    updatedAt = formatIdTimestamp((latest && latest.id) || state.session) || "—";
  }

  const rows = [
    ["Name", name],
    ["Folder", sessionName || "Creating..."],
    ["Model", model],
    ["Aspect ratio", ratio],
    ["Versions", versions],
    ["Created", createdAt],
    ["Last updated", updatedAt],
  ];
  rows.forEach(([label, value]) => {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    if (label === "Name" && sessionName) {
      dd.className = "session-info-name-cell";
      const span = document.createElement("span");
      span.textContent = value;
      const renameBtn = document.createElement("button");
      renameBtn.type = "button";
      renameBtn.className = "icon-button info-inline-rename";
      renameBtn.title = "Rename session";
      renameBtn.setAttribute("aria-label", "Rename session");
      renameBtn.disabled = state.busy;
      renameBtn.innerHTML =
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 20h9"></path>' +
        '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>';
      renameBtn.addEventListener("click", async () => {
        await renameSession({
          session: sessionName,
          custom_title: customTitle,
          title: name,
        });
        if (!el("session-info-modal").hidden) {
          openSessionInfoModal(targetItem ? { session: sessionName } : null);
        }
      });
      dd.append(span, renameBtn);
    } else {
      dd.textContent = value;
    }
    list.append(dt, dd);
  });
  el("session-info-modal").hidden = false;
}

function closeSessionInfoModal() {
  el("session-info-modal").hidden = true;
}

function renderPresetSummary() {
  // 基本信息已移至顶栏标题悬浮的 Info 弹窗中展示。
}

function renderInitialInputs() {
  renderEditAttachments();
}

function selectedInputItems() {
  return sessionInputs().filter((item) => state.selectedInputIds.has(item.id));
}

function renderPromptSourceOptions(entry, preferredSource = "sent") {
  const hasRevised = Boolean(entry && entry.revised_prompt);
  const optionsEl = el("prompt-source-options");
  optionsEl.hidden = !hasRevised;
  const options = [{ value: "sent", text: "Submitted" }];
  if (hasRevised) {
    const modelLabel = entry.model || "Model revised";
    options.push({ value: "revised", text: modelLabel });
  }
  const selected = hasRevised && preferredSource === "revised" ? "revised" : "sent";
  renderRadios(
    optionsEl,
    "prompt-source",
    options,
    selected,
    () => renderPromptText(entry)
  );
  renderPromptText(entry);
}

function renderPromptText(entry) {
  const source = checkedValue("prompt-source") || "sent";
  el("prompt-text").textContent =
    source === "revised" && entry.revised_prompt ? entry.revised_prompt : entry.prompt || "";
}

function renderViewer() {
  const entry = currentEntry();
  const loading = state.loading;
  const viewer = el("viewer");
  const loadingEl = el("viewer-loading");
  renderPresetSummary();

  loadingEl.hidden = !loading;
  if (loading) {
    viewer.style.setProperty("--ratio", String(loading.ratio || 1));
  }

  const showImage = Boolean(entry) && !(loading && loading.isInitial);
  el("current-image").hidden = !showImage;
  viewer.classList.toggle("empty", !showImage);
  el("view-options").hidden = !showImage;
  el("output-controls").hidden = !showImage;
  if (!showImage) {
    return;
  }

  const view = selectedView(entry);
  // 原图和它的像素图宽高比相同，显示区域按这个比例排版。
  const [width, height] = entry.actual_size.split("x").map(Number);
  const ratio = String(width / height);
  viewer.style.setProperty("--ratio", ratio);
  el("current-image").style.setProperty("--ratio", ratio);
  el("current-image").classList.toggle("pixel", view.isPixel);
  el("current-image").src = view.url;
}

function downloadSelected() {
  const entry = currentEntry();
  if (!entry) {
    return;
  }
  const view = selectedView(entry);
  const link = document.createElement("a");
  link.href = view.url;
  link.download = view.filename;
  document.body.append(link);
  link.click();
  link.remove();
}

function entryRefCount(entry) {
  if (!entry) {
    return 0;
  }
  if (entry.kind === "generate") {
    return entry.input_images ? entry.input_images.length : entry.upload_count || 0;
  }
  const extraUploads = entry.upload_images ? entry.upload_images.length : entry.upload_count || 0;
  return (entry.reference_ids || []).length + (entry.input_ids || []).length + extraUploads;
}

function describeEntry(entry, index) {
  const refCount = entryRefCount(entry);
  const refText = refCount > 0 ? ` · ${refCount} ref${refCount > 1 ? "s" : ""}` : "";
  if (entry.kind === "edit") {
    const parentNum = entryNumber(entry.parent);
    const base = parentNum > 0 ? `#${index + 1} Edit of #${parentNum}` : `#${index + 1} Edit`;
    return `${base}${refText}`;
  }
  return `#${index + 1} Draft${refText}`;
}

function createInfoThumb(url, label) {
  const item = document.createElement("li");
  item.className = "info-thumb";
  item.title = label;

  const img = document.createElement("img");
  img.src = url;
  img.alt = label;
  img.addEventListener("click", () => openImageModal(url, label));

  const caption = document.createElement("span");
  caption.className = "info-thumb-label";
  caption.textContent = label;

  item.append(img, caption);
  return item;
}

let versionInfoIndex = -1;

function updateVersionInfoNav() {
  const nav = el("version-info-nav");
  const total = state.entries.length;
  nav.hidden = total <= 1;
  el("version-info-prev").disabled = versionInfoIndex <= 0;
  el("version-info-next").disabled = versionInfoIndex < 0 || versionInfoIndex >= total - 1;
}

function stepVersionInfo(delta) {
  const nextIndex = versionInfoIndex + delta;
  if (nextIndex < 0 || nextIndex >= state.entries.length) {
    return;
  }
  const preferredSource = checkedValue("prompt-source") || "sent";
  openVersionInfoModal(state.entries[nextIndex], nextIndex + 1, preferredSource);
}

function openVersionInfoModal(entry, versionNumber, preferredSource = "sent") {
  versionInfoIndex = state.entries.findIndex((item) => item.id === entry.id);
  const parentNum = entry.kind === "edit" ? entryNumber(entry.parent) : 0;
  const subtitle =
    entry.kind === "edit"
      ? parentNum > 0
        ? `Edit of #${parentNum}`
        : "Edit"
      : "Draft";
  el("version-info-title").textContent = `Version #${versionNumber} · ${subtitle}`;
  renderPromptSourceOptions(entry, preferredSource);

  const parentEntry =
    entry.kind === "edit" ? state.entries.find((item) => item.id === entry.parent) : null;
  const outputItem = entry.image
    ? { url: entry.image, label: `#${versionNumber} (Output)` }
    : null;
  const inputItems = [];
  if (parentEntry) {
    inputItems.push({ url: parentEntry.image, label: `#${parentNum} (Source)` });
  }
  if (entry.kind === "generate") {
    (entry.input_images || []).forEach((item) => {
      inputItems.push({ url: item.url, label: item.name });
    });
  } else {
    (entry.reference_ids || []).forEach((refId) => {
      const refEntry = state.entries.find((item) => item.id === refId);
      if (refEntry) {
        inputItems.push({ url: refEntry.image, label: `#${entryNumber(refId)}` });
      }
    });
    const inputMap = new Map(sessionInputs().map((item) => [item.id, item]));
    (entry.input_ids || []).forEach((inputId) => {
      const inputItem = inputMap.get(inputId);
      if (inputItem) {
        inputItems.push({ url: inputItem.url, label: inputItem.name });
      }
    });
    (entry.upload_images || []).forEach((item) => {
      inputItems.push({ url: item.url, label: item.name });
    });
  }

  const imagesSection = el("info-images-section");
  const listEl = el("info-image-list");
  const emptyEl = el("info-image-empty");
  listEl.replaceChildren();
  if (outputItem) {
    listEl.append(createInfoThumb(outputItem.url, outputItem.label));
  }
  if (outputItem && inputItems.length > 0) {
    const divider = document.createElement("li");
    divider.className = "info-thumb-divider";
    divider.setAttribute("aria-hidden", "true");
    listEl.append(divider);
  }
  inputItems.forEach((item) => listEl.append(createInfoThumb(item.url, item.label)));

  const hasUnsavedLegacyUploads =
    Boolean(entry.upload_count) &&
    !entry.upload_images &&
    !(entry.input_images || []).length;

  imagesSection.hidden = !outputItem && inputItems.length === 0 && !hasUnsavedLegacyUploads;
  if (hasUnsavedLegacyUploads) {
    emptyEl.textContent = `${entry.upload_count} uploaded reference image(s) (not saved in older version).`;
    emptyEl.hidden = false;
  } else {
    emptyEl.hidden = true;
  }

  renderVersionUsage(entry);
  updateVersionInfoNav();
  el("version-info-modal").hidden = false;
}

function closeVersionInfoModal() {
  versionInfoIndex = -1;
  el("version-info-modal").hidden = true;
}

function renderEntries() {
  const list = el("entries");
  list.replaceChildren();
  const hasPending = Boolean(state.pendingEntry);
  state.entries.forEach((entry, index) => {
    const isCurrent = !hasPending && entry.id === state.currentId;
    const item = document.createElement("li");
    item.classList.toggle("current", isCurrent);
    item.addEventListener("click", () => {
      if (state.busy) {
        return;
      }
      selectEntry(entry.id);
    });

    const thumbnail = document.createElement("img");
    thumbnail.src = entry.image;
    thumbnail.alt = "";

    const text = document.createElement("div");
    text.className = "entry-body";
    const kind = document.createElement("div");
    kind.className = "entry-kind";
    kind.textContent = describeEntry(entry, index);
    const userText = document.createElement("div");
    userText.className = "entry-text";
    userText.textContent = entry.user_text;
    text.append(kind, userText);

    const infoBtn = document.createElement("button");
    infoBtn.type = "button";
    infoBtn.className = "icon-button entry-info";
    infoBtn.title = "Version details";
    infoBtn.setAttribute("aria-label", `Details for version #${index + 1}`);
    infoBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="9"></circle>' +
      '<path d="M12 16v-4"></path><path d="M12 8h.01"></path></svg>';
    infoBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      openVersionInfoModal(entry, index + 1);
    });

    item.append(thumbnail, text, infoBtn);
    list.append(item);
  });

  if (state.pendingEntry) {
    const item = document.createElement("li");
    item.className = "current pending";

    const thumb = document.createElement("div");
    thumb.className = "entry-thumb-loading";
    const spinner = document.createElement("span");
    spinner.className = "loading-spinner entry-thumb-spinner";
    spinner.setAttribute("role", "status");
    spinner.setAttribute("aria-label", "Loading");
    thumb.append(spinner);

    const text = document.createElement("div");
    text.className = "entry-body";
    const kind = document.createElement("div");
    kind.className = "entry-kind";
    kind.textContent = describeEntry(state.pendingEntry, state.entries.length);
    const userText = document.createElement("div");
    userText.className = "entry-text";
    userText.textContent = state.pendingEntry.user_text;
    text.append(kind, userText);

    item.append(thumb, text);
    list.append(item);
  }
  list.scrollTop = list.scrollHeight;
}

// 历史版本为单选基准图，不再多选其他版本作为参考图。
function editReferenceIds() {
  return [];
}

function renderReferenceSummary() {
  // 已移除底部参考图文字提示。
}

function pixelateImageData(sourceData, sourceWidth, sourceHeight, width, height) {
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext("2d");
  const outImg = outCtx.createImageData(width, height);
  const out = outImg.data;
  const src = sourceData.data;

  for (let cellY = 0; cellY < height; cellY++) {
    const top = Math.floor((cellY * sourceHeight) / height);
    const bottom = Math.floor(((cellY + 1) * sourceHeight) / height);
    for (let cellX = 0; cellX < width; cellX++) {
      const left = Math.floor((cellX * sourceWidth) / width);
      const right = Math.floor(((cellX + 1) * sourceWidth) / width);

      // 与 server.py 一致：先抹掉低 3 位归类投票，再在胜出类里取出现最多的原始颜色。
      const coarseCounts = new Map();
      let bestCoarse = 0;
      let bestCoarseCount = -1;

      for (let y = top; y < bottom; y++) {
        let idx = (y * sourceWidth + left) * 4;
        for (let x = left; x < right; x++, idx += 4) {
          const coarseKey = ((src[idx] & 0xf8) << 16) | ((src[idx + 1] & 0xf8) << 8) | (src[idx + 2] & 0xf8);
          const count = (coarseCounts.get(coarseKey) || 0) + 1;
          coarseCounts.set(coarseKey, count);
          if (count > bestCoarseCount) {
            bestCoarseCount = count;
            bestCoarse = coarseKey;
          }
        }
      }

      const exactCounts = new Map();
      let bestColor = bestCoarse;
      let bestColorCount = -1;

      for (let y = top; y < bottom; y++) {
        let idx = (y * sourceWidth + left) * 4;
        for (let x = left; x < right; x++, idx += 4) {
          const r = src[idx];
          const g = src[idx + 1];
          const b = src[idx + 2];
          const coarseKey = ((r & 0xf8) << 16) | ((g & 0xf8) << 8) | (b & 0xf8);
          if (coarseKey !== bestCoarse) {
            continue;
          }
          const exactKey = (r << 16) | (g << 8) | b;
          const count = (exactCounts.get(exactKey) || 0) + 1;
          exactCounts.set(exactKey, count);
          if (count > bestColorCount) {
            bestColorCount = count;
            bestColor = exactKey;
          }
        }
      }

      const outIdx = (cellY * width + cellX) * 4;
      out[outIdx] = (bestColor >> 16) & 0xff;
      out[outIdx + 1] = (bestColor >> 8) & 0xff;
      out[outIdx + 2] = bestColor & 0xff;
      out[outIdx + 3] = 255;
    }
  }

  outCtx.putImageData(outImg, 0, 0);
  return outCanvas.toDataURL("image/png");
}

// 像素图不在本地或云端存储，统一在网页端基于原图即时计算并缓存在内存中。
async function ensureEntryPixels(entry, preferredView = null) {
  if (!entry || !entry.image || entry._pixelsComputed) {
    return;
  }
  const cacheKey = `${state.session || ""}:${entry.id}`;
  if (pixelatingIds.has(cacheKey)) {
    return;
  }
  pixelatingIds.add(cacheKey);
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = entry.image;
    });
    const sourceWidth = img.naturalWidth;
    const sourceHeight = img.naturalHeight;
    if (!sourceWidth || !sourceHeight) {
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = sourceWidth;
    canvas.height = sourceHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const sourceData = ctx.getImageData(0, 0, sourceWidth, sourceHeight);

    const generated = {};
    for (const target of state.targetSizes || DEFAULT_TARGET_SIZES) {
      const { width, height } = target;
      if (width * sourceHeight !== height * sourceWidth) {
        continue;
      }
      generated[`${width}x${height}`] = pixelateImageData(
        sourceData,
        sourceWidth,
        sourceHeight,
        width,
        height
      );
    }
    entry.pixels = generated;
    entry._pixelsComputed = true;
    if (state.currentId === entry.id) {
      renderViewOptions(entry, preferredView);
      renderViewer();
    }
  } catch {
    // 忽略像素化失败，保持原图可用。
  } finally {
    pixelatingIds.delete(cacheKey);
  }
}

function selectEntry(entryId, preferredView = null) {
  state.currentId = entryId;
  state.referenceIds.delete(entryId);
  const entry = currentEntry();
  if (entry) {
    if (!entry._pixelsComputed) {
      entry.pixels = {};
      ensureEntryPixels(entry, preferredView);
    }
    renderViewOptions(entry, preferredView);
  }
  renderInitialInputs();
  renderEntries();
  renderViewer();
  renderReferenceSummary();
  el("edit-button").disabled = state.busy || !entry;
  persistUiState(true);
}

async function submit(url, buildBody, pendingMessage) {
  if (state.busy) {
    return null;
  }
  setBusy(true);
  setStatus(pendingMessage);
  try {
    const entry = await requestJson(url, await buildBody());
    state.pendingEntry = null;
    state.entries.push(entry);
    selectEntry(entry.id);
    setStatus("");
    return entry;
  } catch (error) {
    state.pendingEntry = null;
    renderEntries();
    setStatus(error.message, true);
    return null;
  } finally {
    setBusy(false);
  }
}

function sizeRatio(sizeText) {
  const [width, height] = (sizeText || "1x1").split("x").map(Number);
  return width && height ? width / height : 1;
}

async function generate() {
  if (state.busy) {
    return;
  }
  const subject = el("subject").value.trim();
  if (!subject) {
    setStatus("Please describe what to draw.", true);
    return;
  }
  const checked = checkedUploads("generate");
  const uploads = checked.map((upload) => ({
    name: upload.name,
    data_url: upload.dataUrl,
  }));
  if (uploads.length > state.maxReferenceImages) {
    setStatus(`At most ${state.maxReferenceImages} reference images are allowed.`, true);
    return;
  }

  const shapeId = checkedValue("shape");
  const shape = state.shapes.find((item) => item.id === shapeId);
  const model = el("model-select").value;
  const previous = {
    session: state.session,
    sessionMeta: state.sessionMeta,
    entries: state.entries,
    currentId: state.currentId,
  };

  const pendingSession = {
    title: subject,
    model,
    shapeLabel: shape ? shape.label : "",
    outputSize: shape ? shape.output_size : "",
    inputs: checked.map((upload, index) => ({
      id: `pending-${index}`,
      name: upload.name,
      url: upload.dataUrl,
    })),
  };
  let resolvedTitle = "";
  let createdSession = null;
  let failed = false;

  setHistoryDrawer(false);
  state.pendingSession = pendingSession;
  state.pendingEntry = {
    kind: "generate",
    parent: null,
    user_text: subject,
    upload_count: uploads.length,
  };
  state.loading = {
    text: "Generating image...",
    ratio: sizeRatio(shape ? shape.output_size : "1x1"),
    isInitial: true,
  };
  setBusy(true);
  setStatus("");
  state.session = null;
  state.sessionMeta = {};
  state.entries = [];
  state.currentId = null;
  state.referenceIds.clear();
  state.selectedInputIds.clear();
  selectEntry(null);
  setPage("editor");

  // 与生图并行向 DeepSeek 请求标题，返回后立刻刷新顶栏标题，不等待生图完成。
  requestJson("/api/summarize_title", { subject })
    .then((data) => {
      const title = (data && data.title ? data.title : "").trim();
      if (!title || failed) {
        return;
      }
      resolvedTitle = title;
      if (state.pendingSession === pendingSession) {
        pendingSession.title = title;
        updateHeaderSessionTitle();
      }
      if (createdSession) {
        if (state.session === createdSession) {
          state.sessionMeta = { ...state.sessionMeta, title };
          updateHeaderSessionTitle();
        }
        requestJson("/api/session/rename", { session: createdSession, title })
          .then(() => refreshSessions())
          .catch(() => {});
      }
    })
    .catch(() => {});

  try {
    const result = await requestJson("/api/generate", {
      model,
      shape_id: shapeId,
      subject,
      uploads,
    });
    createdSession = result.session;
    state.loading = null;
    state.pendingSession = null;
    state.pendingEntry = null;
    state.session = result.session;
    state.sessionMeta = result.meta || {};
    if (resolvedTitle) {
      state.sessionMeta = { ...state.sessionMeta, title: resolvedTitle };
    }
    state.entries = [result.entry];
    state.uploads.generate = [];
    state.uploads.edit = [];
    el("subject").value = "";
    el("instruction").value = "";
    renderUploads("generate");
    renderUploads("edit");
    selectEntry(result.entry.id);
    setPage("editor");
    persistUiState(true);
    if (resolvedTitle) {
      requestJson("/api/session/rename", { session: createdSession, title: resolvedTitle })
        .catch(() => {})
        .finally(() => refreshSessions());
    } else {
      refreshSessions();
    }
    setStatus("");
  } catch (error) {
    failed = true;
    state.loading = null;
    state.pendingSession = null;
    state.pendingEntry = null;
    state.session = previous.session;
    state.sessionMeta = previous.sessionMeta;
    state.entries = previous.entries;
    selectEntry(previous.currentId);
    setPage("home");
    setStatus(error.message, true);
  } finally {
    setBusy(false);
  }
}

async function edit() {
  if (state.busy) {
    return;
  }
  const instruction = el("instruction").value.trim();
  if (!instruction) {
    setStatus("Please describe the change.", true);
    return;
  }
  const referenceIds = editReferenceIds();
  const inputIds = selectedInputItems().map((item) => item.id);
  const uploads = checkedUploads("edit").map((upload) => ({
    name: upload.name,
    data_url: upload.dataUrl,
  }));
  const total = 1 + referenceIds.length + inputIds.length + uploads.length;
  if (total > state.maxReferenceImages) {
    setStatus(`At most ${state.maxReferenceImages} images are allowed per request.`, true);
    return;
  }
  const root = rootGenerateEntry();
  const model = (root && root.model) || el("model-select").value;
  const current = currentEntry();
  state.loading = {
    text: "Applying edit...",
    ratio: sizeRatio(current ? current.actual_size : "1x1"),
    isInitial: false,
  };
  state.pendingEntry = {
    kind: "edit",
    parent: state.currentId,
    user_text: instruction,
    reference_ids: referenceIds,
    input_ids: inputIds,
    upload_count: uploads.length,
  };
  renderViewer();
  renderEntries();
  try {
    const entry = await submit(
      "/api/edit",
      async () => ({
        session: state.session,
        model,
        parent_id: state.currentId,
        instruction,
        reference_ids: referenceIds,
        input_ids: inputIds,
        uploads,
      }),
      ""
    );
    if (entry) {
      // 修改成功后取消所有参考图的勾选，上传的图片保留在列表里，需要时再勾选。
      el("instruction").value = "";
      state.referenceIds.clear();
      state.selectedInputIds.clear();
      renderInitialInputs();
      renderEntries();
      uncheckUploads("edit");
      refreshSessions();
    }
  } finally {
    state.loading = null;
    state.pendingEntry = null;
    renderViewer();
    renderEntries();
  }
}

// 加载某一次请求（session）的内容并还原上次保存的绘画状态。
function loadSession(session) {
  const uiState = session.ui_state || {};
  state.session = session.session;
  state.sessionMeta = session.meta || {};
  state.entries = session.entries || [];
  state.referenceIds.clear();
  state.selectedInputIds.clear();

  const validEntryIds = new Set(state.entries.map((entry) => entry.id));
  (uiState.reference_ids || []).forEach((id) => {
    if (validEntryIds.has(id)) {
      state.referenceIds.add(id);
    }
  });
  const validInputIds = new Set(sessionInputs().map((item) => item.id));
  (uiState.input_ids || []).forEach((id) => {
    if (validInputIds.has(id)) {
      state.selectedInputIds.add(id);
    }
  });

  if (typeof uiState.instruction === "string") {
    el("instruction").value = uiState.instruction;
  }
  if (typeof uiState.subject === "string") {
    el("subject").value = uiState.subject;
  }

  const savedCurrent = validEntryIds.has(uiState.current_id) ? uiState.current_id : null;
  const last = state.entries[state.entries.length - 1];
  selectEntry(savedCurrent || (last ? last.id : null), uiState.view || ORIGINAL_VIEW);
  setPage(uiState.page === "editor" && state.entries.length > 0 ? "editor" : "home");
}

function closeModelMenu() {
  const menu = el("model-menu");
  const trigger = el("model-trigger");
  if (menu) {
    menu.hidden = true;
  }
  if (trigger) {
    trigger.setAttribute("aria-expanded", "false");
  }
}

function toggleModelMenu() {
  const menu = el("model-menu");
  const trigger = el("model-trigger");
  if (!menu || !trigger) {
    return;
  }
  const willOpen = menu.hidden;
  menu.hidden = !willOpen;
  trigger.setAttribute("aria-expanded", willOpen ? "true" : "false");
}

function syncModelLabel() {
  const currentId = el("model-select").value;
  const selected = state.models.find((item) => item.id === currentId) || state.models[0];
  el("model-label").textContent = selected ? selected.label : "";
  const menu = el("model-menu");
  if (menu) {
    menu.querySelectorAll(".model-option").forEach((btn) => {
      const isSelected = btn.dataset.modelId === (selected ? selected.id : "");
      btn.classList.toggle("selected", isSelected);
      btn.setAttribute("aria-selected", isSelected ? "true" : "false");
    });
  }
}

function selectModel(modelId, shouldPersist = true) {
  if (!state.models.some((item) => item.id === modelId)) {
    return;
  }
  el("model-select").value = modelId;
  syncModelLabel();
  closeModelMenu();
  if (shouldPersist) {
    persistUiState(true);
  }
}

function applySavedHomeControls(uiState) {
  if (!uiState) {
    return;
  }
  if (uiState.model && state.models.some((item) => item.id === uiState.model)) {
    el("model-select").value = uiState.model;
  }
  syncModelLabel();
}

function renderModelOptions(models) {
  state.models = models;
  const select = el("model-select");
  const menu = el("model-menu");
  menu.replaceChildren();
  models.forEach((model) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "model-option";
    button.setAttribute("role", "option");
    button.dataset.modelId = model.id;

    const nameEl = document.createElement("span");
    nameEl.className = "model-option-name";
    nameEl.textContent = model.label;

    const check = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    check.setAttribute("class", "model-option-check");
    check.setAttribute("viewBox", "0 0 24 24");
    check.setAttribute("width", "16");
    check.setAttribute("height", "16");
    check.setAttribute("fill", "none");
    check.setAttribute("stroke", "currentColor");
    check.setAttribute("stroke-width", "2.2");
    check.setAttribute("stroke-linecap", "round");
    check.setAttribute("stroke-linejoin", "round");
    check.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M5 13l4 4L19 7");
    check.append(path);

    button.append(nameEl, check);
    button.addEventListener("click", () => selectModel(model.id, true));
    menu.append(button);
  });
  if (!select.value || !models.some((item) => item.id === select.value)) {
    select.value = models[0] ? models[0].id : "";
  }
  syncModelLabel();
}

function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = isDark ? "dark" : "light";
  const button = el("theme-toggle");
  const label = isDark ? "Switch to light mode" : "Switch to dark mode";
  button.title = label;
  button.setAttribute("aria-label", label);
}

function initTheme() {
  const saved = window.localStorage.getItem("theme");
  if (saved === "dark" || saved === "light") {
    applyTheme(saved);
    return;
  }
  const prefersDark =
    window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(prefersDark ? "dark" : "light");
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  window.localStorage.setItem("theme", next);
}

async function init() {
  initTheme();
  el("theme-toggle").addEventListener("click", toggleTheme);
  el("history-toggle").addEventListener("click", () => {
    setHistoryDrawer(!el("history-drawer").classList.contains("open"));
  });
  el("history-close").addEventListener("click", () => setHistoryDrawer(false));
  el("history-backdrop").addEventListener("click", () => setHistoryDrawer(false));
  el("header-new-session").addEventListener("click", () => {
    setStatus("");
    setPage("home");
    el("subject").focus();
    persistUiState(true);
  });
  el("header-center").addEventListener("click", () => openSessionInfoModal());
  el("session-info-close").addEventListener("click", closeSessionInfoModal);
  el("session-info-modal").addEventListener("click", (event) => {
    if (event.target === el("session-info-modal")) {
      closeSessionInfoModal();
    }
  });
  el("session-menu-pin").addEventListener("click", () => togglePinSession(activeMenuSession));
  el("session-menu-rename").addEventListener("click", () => renameSession(activeMenuSession));
  el("session-menu-info").addEventListener("click", () => {
    const item = activeMenuSession;
    closeSessionMenu();
    if (item) {
      openSessionInfoModal(item);
    }
  });
  el("session-menu-delete").addEventListener("click", () => {
    if (activeMenuSession) {
      deleteSessionByName(activeMenuSession.session, activeMenuSession.title);
    }
  });
  el("session-list").addEventListener("scroll", closeSessionMenu);
  el("dialog-cancel").addEventListener("click", () => closeDialog(false));
  el("dialog-ok").addEventListener("click", () => closeDialog(true));
  el("dialog-modal").addEventListener("click", (event) => {
    if (event.target === el("dialog-modal")) {
      closeDialog(false);
    }
  });
  el("dialog-input").addEventListener("input", autoResizeDialogInput);
  el("dialog-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      closeDialog(true);
    }
  });
  el("generate-button").addEventListener("click", generate);
  el("edit-button").addEventListener("click", edit);
  el("download-button").addEventListener("click", downloadSelected);
  el("output-info-button").addEventListener("click", () => {
    const entry = currentEntry();
    if (entry) {
      openVersionInfoModal(entry, entryNumber(entry.id));
    }
  });
  el("version-info-close").addEventListener("click", closeVersionInfoModal);
  el("version-info-prev").addEventListener("click", () => stepVersionInfo(-1));
  el("version-info-next").addEventListener("click", () => stepVersionInfo(1));
  el("version-info-modal").addEventListener("click", (event) => {
    if (event.target === el("version-info-modal") || event.target === el("version-info-shell")) {
      closeVersionInfoModal();
    }
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest("#session-menu") && !event.target.closest(".session-more")) {
      closeSessionMenu();
    }
    if (
      el("history-drawer").classList.contains("open") &&
      window.innerWidth < 1400 &&
      !event.target.closest(
        "#history-drawer, #history-toggle, #theme-toggle, #session-menu, #dialog-modal, #session-info-modal"
      )
    ) {
      setHistoryDrawer(false);
    }
  });
  el("modal-close").addEventListener("click", closeImageModal);
  el("image-modal").addEventListener("click", (event) => {
    if (event.target === el("image-modal")) {
      closeImageModal();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !el("version-info-modal").hidden &&
      el("image-modal").hidden &&
      el("dialog-modal").hidden
    ) {
      event.preventDefault();
      stepVersionInfo(event.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (event.key === "Escape") {
      if (!el("dialog-modal").hidden) {
        closeDialog(false);
        return;
      }
      if (!el("image-modal").hidden) {
        closeImageModal();
        return;
      }
      if (!el("version-info-modal").hidden) {
        closeVersionInfoModal();
        return;
      }
      if (!el("session-info-modal").hidden) {
        closeSessionInfoModal();
        return;
      }
      if (!el("model-menu").hidden) {
        closeModelMenu();
        return;
      }
      if (!el("session-menu").hidden) {
        closeSessionMenu();
        return;
      }
      if (window.innerWidth < 1400) {
        setHistoryDrawer(false);
      }
    }
  });
  el("generate-files").addEventListener("change", () => addUploads("generate"));
  el("edit-files").addEventListener("change", () => addUploads("edit"));
  el("model-trigger").addEventListener("click", (event) => {
    event.stopPropagation();
    toggleModelMenu();
  });
  document.addEventListener("click", (event) => {
    if (!el("model-menu").hidden && !event.target.closest("#model-picker")) {
      closeModelMenu();
    }
  });
  el("subject").addEventListener("input", () => persistUiState(false));
  el("instruction").addEventListener("input", () => persistUiState(false));
  const wideSidebarQuery = window.matchMedia("(min-width: 1400px)");
  const handleViewportChange = () => {
    setHistoryDrawer(false);
  };
  if (wideSidebarQuery.addEventListener) {
    wideSidebarQuery.addEventListener("change", handleViewportChange);
  }
  window.addEventListener("beforeunload", () => {
    if (saveStateTimer) {
      flushUiState(true);
    }
  });
  // 点击底部工具栏的选项与按钮时，不抢走输入框焦点（保留 select 原生下拉行为）。
  document.querySelectorAll(".composer-row, .edit-composer-row").forEach((row) => {
    row.addEventListener("mousedown", (event) => {
      if (!event.target.closest("select")) {
        event.preventDefault();
      }
    });
  });

  try {
    const config = await requestJson("/api/config");
    state.shapes = config.shapes;
    if (Array.isArray(config.target_sizes) && config.target_sizes.length) {
      state.targetSizes = config.target_sizes;
    }
    state.maxReferenceImages = config.max_reference_images;
    const rawModels = config.models || (config.model ? [config.model] : []);
    const models = rawModels.map((item) =>
      typeof item === "string"
        ? { id: item, label: item, fast_model: null, supports_prompt_enhance: false }
        : item
    );
    renderModelOptions(models);
    el("key-warning").hidden = config.has_api_key;

    const tabState = readTabState();
    let history = null;
    if (tabState && tabState.page === "editor" && tabState.session) {
      try {
        history = await requestJson(`/api/history?session=${encodeURIComponent(tabState.session)}`);
      } catch {
        history = null;
      }
    }
    if (!history) {
      history = await requestJson("/api/history");
    }
    const serverUiState = history.ui_state || {};
    // 仅同标签页刷新时恢复页面与编辑状态；新开标签页默认进入首页（保留比例与模型偏好）。
    const effectiveUiState = tabState
      ? {
          ...serverUiState,
          ...tabState,
          page: tabState.page === "editor" && history.session === tabState.session ? "editor" : "home",
        }
      : {
          shape_id: serverUiState.shape_id || null,
          model: serverUiState.model || null,
          page: "home",
          instruction: "",
          subject: "",
        };
    renderShapeOptions(effectiveUiState.shape_id || null);
    applySavedHomeControls(effectiveUiState);
    if (effectiveUiState.page === "editor") {
      loadSession({ ...history, ui_state: effectiveUiState });
    } else {
      state.session = null;
      state.sessionMeta = {};
      state.entries = [];
      state.currentId = null;
      state.referenceIds.clear();
      state.selectedInputIds.clear();
      if (typeof effectiveUiState.subject === "string") {
        el("subject").value = effectiveUiState.subject;
      }
      el("instruction").value = "";
      selectEntry(null);
      setPage("home");
    }
    state.hydrated = true;
    writeTabState(JSON.stringify(buildUiStatePayload()));
    refreshSessions();
  } catch (error) {
    setStatus(`Failed to initialize: ${error.message}`, true);
  }
}

init();
