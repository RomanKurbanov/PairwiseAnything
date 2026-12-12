const APP_VERSION = String(globalThis.__PAIRWISE_APP_VERSION__ || Date.now().toString(36));
const APP_ASSETS = globalThis.__PAIRWISE_APP_ASSETS__ || {};
const resolverUrl = APP_ASSETS.resolver
  ? new URL(APP_ASSETS.resolver, document.baseURI).href
  : `./image-resolver.js?v=${encodeURIComponent(APP_VERSION)}`;
const { DEFAULT_RESOLVER_ORDER, canonicalImageUrl, findImage, isLikelyWrongImage } = await import(resolverUrl);

const STORAGE_KEY = "pairwise-ranker-state-v1";
const IMAGE_CACHE_KEY = "pairwise-ranker-image-cache-v5";
const IMAGE_CACHE_VERSION_KEY = "pairwise-ranker-image-cache-app-version";
const DEFAULT_PROMPT = "Which one do you prefer?";
const SWIPE_THRESHOLD = 58;
const MISSING_IMAGE_RETRY_MS = 5 * 60 * 1000;
const app = document.querySelector("#app");

let toastTimer = 0;
let pendingSide = null;
let transitionTimer = 0;
let touchStart = null;
let suppressNextClick = false;
let hydrationRun = 0;
let lastRefetchedTmdbCredential = "";

const defaultState = {
  version: 1,
  theme: getInitialTheme(),
  view: "setup",
  draftItems: "",
  appendItems: "",
  prompt: "",
  imageMode: "media",
  tmdbCredential: "",
  resultView: "list",
  previewItemId: null,
  session: null
};

let state = loadState();
let imageCache = loadImageCache();

invalidateImageStateForAppVersion();
normalizeLoadedState();
lastRefetchedTmdbCredential = state.tmdbCredential;
render();
hydrateCurrentSession();

document.addEventListener("keydown", handleKeyboard);
app.addEventListener("click", handleClick);
app.addEventListener("input", handleInput);
app.addEventListener("change", handleChange);
app.addEventListener("mouseover", handlePreviewIntent);
app.addEventListener("focusin", handlePreviewIntent);
app.addEventListener("pointerdown", handlePointerDown);
app.addEventListener("pointermove", handlePointerMove);
app.addEventListener("pointerup", handlePointerUp);
app.addEventListener("error", handleImageLoadError, true);
app.addEventListener("pointercancel", resetTouchDrag);

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? { ...defaultState, ...JSON.parse(raw) } : { ...defaultState };
  } catch {
    return { ...defaultState };
  }
}

function saveState() {
  try {
    if (state.session) {
      state.session.updatedAt = new Date().toISOString();
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    showToast("Local storage is unavailable. Progress will not be saved.");
  }
}

function loadImageCache() {
  try {
    return JSON.parse(localStorage.getItem(IMAGE_CACHE_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveImageCache() {
  try {
    const entries = Object.entries(imageCache).slice(-500);
    localStorage.setItem(IMAGE_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Cache writes are opportunistic.
  }
}

function invalidateImageStateForAppVersion() {
  try {
    const cachedVersion = localStorage.getItem(IMAGE_CACHE_VERSION_KEY);
    if (cachedVersion === APP_VERSION) return;

    imageCache = {};
    localStorage.removeItem(IMAGE_CACHE_KEY);
    localStorage.setItem(IMAGE_CACHE_VERSION_KEY, APP_VERSION);

    if (resetSessionImages(state.session)) {
      saveState();
    }
  } catch {
    imageCache = {};
    resetSessionImages(state.session);
  }
}

function resetSessionImages(session) {
  if (!session?.items?.length) return false;
  let changed = false;
  for (const item of session.items) {
    if (item.image?.status !== "idle" || item.image?.url || item.image?.source || item.failedImageUrls?.length) {
      item.image = { status: "idle", url: "", source: "" };
      item.failedImageUrls = [];
      changed = true;
    }
  }
  return changed;
}

function normalizeLoadedState() {
  if (!state || typeof state !== "object") {
    state = { ...defaultState };
  }
  state = { ...defaultState, ...state };
  state.theme = normalizeTheme(state.theme);
  state.imageMode = normalizeImageMode(state.imageMode);
  state.tmdbCredential = cleanImportedText(state.tmdbCredential);
  applyTheme();
  if (state.session) {
    state.session.imageMode = normalizeImageMode(state.session.imageMode);
    resetMismatchedSessionImages(state.session);
    prepareSession(state.session);
    state.view = state.session.complete ? "results" : "ranking";
  }
}

function resetMismatchedSessionImages(session) {
  for (const item of session.items || []) {
    if (["loading", "missing"].includes(item.image?.status) || isLikelyWrongImage(item.name, item.image)) {
      item.image = { status: "idle", url: "", source: "" };
    }
  }
}

function render() {
  if (!app) return;

  const activeView = state.view === "ranking" && state.session
    ? "ranking"
    : state.view === "results" && state.session
      ? "results"
      : "setup";
  app.dataset.view = activeView;

  if (activeView === "ranking") {
    app.innerHTML = renderRanking();
    return;
  }

  if (activeView === "results") {
    app.innerHTML = renderResults();
    return;
  }

  app.innerHTML = renderSetup();
  updateSetupCount();
}

function renderShell(content, toolbar = "") {
  return `
    <header class="topbar">
      <div class="brand">
        <h1>Pairwise Ranker</h1>
        <p>Paste a list, compare two items at a time, and keep the full ranking saved on this device.</p>
      </div>
      <div class="topbar-actions">
        ${state.view === "results" ? renderImageModeControl(state.session.imageMode, true) : ""}
        ${(state.session?.imageMode ?? state.imageMode) === "media" ? renderTmdbCredentialControl() : ""}
        ${renderThemeSwitch()}
        <div class="toolbar" aria-label="Actions">${toolbar}</div>
      </div>
    </header>
    <input class="file-input" id="jsonImportInput" type="file" accept="application/json,.json" />
    ${content}
    ${renderToast()}
  `;
}

function renderImageModeControl(mode, compact = false) {
  return `
    <div class="${compact ? "resolver-control" : "field"}">
      <label for="imageModeInput">Images</label>
      <select class="select ${compact ? "compact-select" : ""}" id="imageModeInput">
        <option value="media" ${mode === "media" ? "selected" : ""}>Movies, TV &amp; anime</option>
        <option value="games" ${mode === "games" ? "selected" : ""}>Video games</option>
      </select>
    </div>
  `;
}

function renderTmdbCredentialControl() {
  return `
    <label class="resolver-control tmdb-control" for="tmdbCredentialInput">
      <span>TMDB key</span>
      <input
        class="input compact-input"
        id="tmdbCredentialInput"
        type="password"
        autocomplete="off"
        spellcheck="false"
        value="${escapeAttribute(state.tmdbCredential)}"
        placeholder="optional for movies/TV"
      />
    </label>
  `;
}

function renderThemeSwitch() {
  const dark = state.theme === "dark";
  return `
    <button
      class="theme-switch"
      type="button"
      role="switch"
      aria-checked="${dark ? "true" : "false"}"
      aria-label="Dark mode"
      data-action="toggle-theme"
    >
      <span class="switch-track" aria-hidden="true">
        <span class="switch-thumb"></span>
      </span>
      <span class="theme-switch-label">Dark</span>
    </button>
  `;
}

function renderSetup() {
  const count = parseItems(state.draftItems).length;
  const toolbar = state.session
    ? `<button class="button primary" type="button" data-action="resume">Resume</button>`
    : "";
  return renderShell(
    `
      <section class="setup-grid" aria-labelledby="setup-title">
        <div class="panel">
          <div class="panel-inner">
            <div class="label-row">
              <label id="setup-title" for="itemsInput">Items</label>
              <span class="count" id="itemCount">${count} ready</span>
            </div>
            <textarea
              class="textarea"
              id="itemsInput"
              spellcheck="false"
              placeholder="Spirited Away&#10;The Matrix&#10;Cowboy Bebop&#10;Solarpunk&#10;Chess"
            >${escapeHtml(state.draftItems)}</textarea>
          </div>
        </div>
        <div class="panel">
          <div class="panel-inner">
            <div class="field">
              <label for="promptInput">Comparison prompt</label>
              <input
                id="promptInput"
                class="input"
                type="text"
                value="${escapeAttribute(state.prompt)}"
                placeholder="${DEFAULT_PROMPT}"
              />
            </div>
            ${renderImageModeControl(state.imageMode)}
            <div class="status-line" id="setupStatus">${count < 2 ? "Add at least two unique items." : `${count} items will be ranked.`}</div>
            <div class="setup-actions">
              <button class="button primary" type="button" data-action="start" ${count < 2 ? "disabled" : ""}>Start ranking</button>
              <button class="button" type="button" data-action="import-json">Import JSON</button>
              <button class="button ghost" type="button" data-action="clear-setup">Clear</button>
            </div>
            <p class="small-note">Images are fetched directly by the browser from public image sources and saved as thumbnail URLs.</p>
          </div>
        </div>
      </section>
    `,
    toolbar
  );
}

function renderRanking() {
  const session = state.session;
  prepareSession(session);

  if (session.complete) {
    state.view = "results";
    saveState();
    return renderResults();
  }

  const pair = currentPair(session);
  if (!pair) {
    return renderResults();
  }

  const placed = session.ranking.length;
  const total = session.items.length;
  const progress = Math.max(4, Math.round((placed / total) * 100));
  const prompt = session.prompt || DEFAULT_PROMPT;
  const toolbar = `
    <button class="button" type="button" data-action="undo" ${session.history.length ? "" : "disabled"}>Undo</button>
    <button class="button" type="button" data-action="export-json">Export JSON</button>
    <button class="button" type="button" data-action="import-json">Import JSON</button>
    <button class="button warning" type="button" data-action="reset">Reset</button>
  `;

  return renderShell(
    `
      <main class="comparison-shell">
        <div class="progress-wrap" aria-label="Ranking progress">
          <div class="progress-meta">
            <span>${placed} of ${total} placed</span>
            <span>${session.comparisons} comparisons</span>
          </div>
          <div class="progress-track" aria-hidden="true">
            <div class="progress-fill" style="--progress: ${progress}%"></div>
          </div>
        </div>
        <h2 class="comparison-prompt">${escapeHtml(prompt)}</h2>
        <p class="interaction-hint" id="gestureHelp">Drag a card over the other to choose it. Tap still works.</p>
        <section class="comparison-stage" aria-label="Current comparison">
          ${renderChoice(pair.left, "left")}
          <div class="versus" aria-hidden="true">VS</div>
          ${renderChoice(pair.right, "right")}
        </section>
        <p class="sr-only" id="keyboardHelp">Left side can be selected with left arrow or A. Right side can be selected with right arrow or D.</p>
      </main>
    `,
    toolbar
  );
}

function renderChoice(item, side) {
  const selected = pendingSide === side;
  const dimmed = pendingSide && pendingSide !== side;
  return `
    <button
      class="choice-card ${selected ? "is-picked" : ""} ${dimmed ? "is-dimmed" : ""}"
      type="button"
      data-choice="${side}"
      aria-describedby="keyboardHelp gestureHelp"
      aria-label="Choose ${escapeAttribute(item.name)}"
    >
      ${renderImageSlot(item)}
      <span class="choice-body">
        <span class="choice-meta">
          <span class="side-mark">${side === "left" ? "Left" : "Right"}</span>
          <span class="drag-cue" aria-hidden="true">${side === "left" ? "Drag right" : "Drag left"}</span>
          <span class="choice-source">${imageStatusText(item)}</span>
        </span>
        <span class="choice-name">${escapeHtml(item.name)}</span>
      </span>
    </button>
  `;
}

function renderResults() {
  const session = state.session;
  prepareSession(session);
  const rankedItems = session.ranking.map((id) => itemById(session, id)).filter(Boolean);
  const preview = itemById(session, state.previewItemId) || rankedItems[0];
  const toolbar = `
    <div class="view-switch" role="group" aria-label="Result view">
      <button class="button ${state.resultView === "list" ? "is-active" : ""}" type="button" data-action="view-list">List</button>
      <button class="button ${state.resultView === "cards" ? "is-active" : ""}" type="button" data-action="view-cards">Cards</button>
    </div>
    <button class="button" type="button" data-action="copy-results">Copy</button>
    <button class="button" type="button" data-action="export-csv">Export CSV</button>
    <button class="button" type="button" data-action="export-json">Export JSON</button>
    <button class="button" type="button" data-action="import-json">Import JSON</button>
    <button class="button warning" type="button" data-action="reset">Reset</button>
  `;

  const resultBody = state.resultView === "cards"
    ? renderResultCards(rankedItems)
    : renderResultList(rankedItems, preview);
  const body = `${resultBody}${renderAppendPanel(session)}`;

  return renderShell(
    `
      <main>
        <div class="progress-wrap" aria-label="Ranking complete">
          <div class="progress-meta">
            <span>Ranking complete</span>
            <span>${session.comparisons} comparisons</span>
          </div>
          <div class="progress-track" aria-hidden="true">
            <div class="progress-fill" style="--progress: 100%"></div>
          </div>
        </div>
        ${body}
      </main>
    `,
    toolbar
  );
}

function renderAppendPanel(session) {
  const parsed = parseItems(state.appendItems);
  const existing = new Set((session.items || []).map((item) => item.name.toLocaleLowerCase()));
  const newCount = parsed.filter((name) => !existing.has(name.toLocaleLowerCase())).length;
  const duplicateCount = parsed.length - newCount;
  const status = parsed.length
    ? `${newCount} new${duplicateCount ? `, ${duplicateCount} already ranked` : ""}`
    : "Add one item per line.";
  return `
    <section class="append-panel" aria-labelledby="append-title">
      <div class="append-copy">
        <h2 id="append-title">Add more items</h2>
        <p>New items will be inserted into this ranked list with pairwise comparisons.</p>
      </div>
      <div class="append-form">
        <textarea
          class="textarea append-textarea"
          id="appendItemsInput"
          spellcheck="false"
          placeholder="One new item per line"
        >${escapeHtml(state.appendItems)}</textarea>
        <div class="append-actions">
          <span class="status-line" id="appendStatus">${escapeHtml(status)}</span>
          <button class="button primary" type="button" data-action="append-items" ${newCount ? "" : "disabled"}>Add to ranking</button>
        </div>
      </div>
    </section>
  `;
}

function renderResultList(items, preview) {
  return `
    <section class="results-layout">
      <ol class="ranking-list" aria-label="Ranked results">
        ${items
          .map((item, index) => `
            <li
              class="ranking-row ${preview && preview.id === item.id ? "is-active" : ""}"
              tabindex="0"
              data-preview-id="${escapeAttribute(item.id)}"
            >
              <span class="rank-number">${index + 1}</span>
              <span class="ranking-name">${escapeHtml(item.name)}</span>
            </li>
          `)
          .join("")}
      </ol>
      ${preview ? renderPreviewPanel(preview, items.indexOf(preview) + 1) : ""}
    </section>
  `;
}

function renderResultCards(items) {
  return `
    <section class="card-strip" aria-label="Ranked result cards">
      ${items
        .map((item, index) => `
          <article class="result-card">
            ${renderPreviewImage(item)}
            <div class="result-card-body">
              <span class="rank-number">${index + 1}</span>
              <span class="ranking-name">${escapeHtml(item.name)}</span>
            </div>
          </article>
        `)
        .join("")}
    </section>
  `;
}

function renderPreviewPanel(item, rank) {
  return `
    <aside class="preview-panel" aria-label="Selected result preview">
      ${renderPreviewImage(item)}
      <div class="preview-body">
        <p>Rank ${rank}</p>
        <h2>${escapeHtml(item.name)}</h2>
        <p>${imageStatusText(item)}</p>
      </div>
    </aside>
  `;
}

function renderImageSlot(item) {
  return `
    <span class="image-slot">
      ${renderImageContent(item)}
      ${imageTag(item)}
    </span>
  `;
}

function renderPreviewImage(item) {
  return `
    <div class="preview-image">
      ${renderImageContent(item)}
      ${imageTag(item)}
    </div>
  `;
}

function renderImageContent(item) {
  if (item.image?.url) {
    return `<img src="${escapeAttribute(item.image.url)}" data-image-id="${escapeAttribute(item.id)}" data-image-url="${escapeAttribute(item.image.url)}" alt="" loading="eager" decoding="async" referrerpolicy="no-referrer" draggable="false" />`;
  }
  return `
    <span class="placeholder">
      ${escapeHtml(initials(item.name))}
    </span>
  `;
}

function imageTag(item) {
  if (item.image?.url && item.image.source) {
    return `<span class="source-tag">${escapeHtml(item.image.source)}</span>`;
  }
  if (item.image?.status === "loading") {
    return `<span class="loading-tag">Loading image</span>`;
  }
  if (item.image?.status === "missing") {
    return `<span class="loading-tag">No public thumbnail</span>`;
  }
  if (item.image?.status === "error") {
    return `<span class="loading-tag">Image unavailable</span>`;
  }
  return "";
}

function renderToast() {
  const message = app?.dataset.toast || "";
  return message ? `<div class="toast" role="status">${escapeHtml(message)}</div>` : "";
}

function handleInput(event) {
  if (event.target.id === "itemsInput") {
    state.draftItems = event.target.value;
    saveState();
    updateSetupCount();
  }

  if (event.target.id === "promptInput") {
    state.prompt = event.target.value;
    saveState();
  }

  if (event.target.id === "appendItemsInput") {
    state.appendItems = event.target.value;
    saveState();
    updateAppendStatus();
  }

  if (event.target.id === "tmdbCredentialInput") {
    state.tmdbCredential = event.target.value.trim();
    saveState();
  }
}

function handleChange(event) {
  if (event.target.id === "jsonImportInput") {
    const file = event.target.files?.[0];
    event.target.value = "";
    importJsonFile(file);
  }

  if (event.target.id === "tmdbCredentialInput") {
    setTmdbCredential(event.target.value, true);
  }

  if (event.target.id === "imageModeInput") {
    setImageMode(event.target.value);
  }
}

function handleClick(event) {
  if (suppressNextClick) {
    suppressNextClick = false;
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  const choice = event.target.closest("[data-choice]");
  if (choice) {
    chooseSide(choice.dataset.choice);
    return;
  }

  const actionButton = event.target.closest("[data-action]");
  if (!actionButton) return;

  const action = actionButton.dataset.action;
  if (action === "start") startRanking();
  if (action === "resume") {
    state.view = state.session?.complete ? "results" : "ranking";
    saveState();
    render();
  }
  if (action === "toggle-theme") toggleTheme();
  if (action === "clear-setup") clearSetup();
  if (action === "reset") resetSession();
  if (action === "undo") undoComparison();
  if (action === "view-list") setResultView("list");
  if (action === "view-cards") setResultView("cards");
  if (action === "copy-results") copyResults();
  if (action === "export-csv") downloadCsv();
  if (action === "export-json") downloadJson();
  if (action === "import-json") openJsonImport();
  if (action === "append-items") appendItemsToRanking();
}

function handlePreviewIntent(event) {
  const row = event.target.closest?.("[data-preview-id]");
  if (!row || state.view !== "results") return;
  state.previewItemId = row.dataset.previewId;
  saveState();
  render();
}

function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark";
  applyTheme();
  saveState();
  render();
}

function handleKeyboard(event) {
  if (!state.session || state.view !== "ranking" || isTypingTarget(event.target)) return;
  const key = event.key.toLowerCase();
  if (key === "arrowleft" || key === "a") {
    event.preventDefault();
    chooseSide("left");
  }
  if (key === "arrowright" || key === "d") {
    event.preventDefault();
    chooseSide("right");
  }
}

function handleImageLoadError(event) {
  const image = event.target;
  if (image?.tagName !== "IMG" || !image.dataset.imageId || !state.session) return;

  const item = itemById(state.session, image.dataset.imageId);
  if (!item?.image?.url) return;

  const failedUrl = image.dataset.imageUrl || image.currentSrc || image.src || item.image.url;
  if (canonicalImageUrl(item.image.url) !== canonicalImageUrl(failedUrl)) return;

  item.failedImageUrls = [...new Set([...(item.failedImageUrls || []), failedUrl])].slice(-8);
  const cacheKey = imageCacheKey(state.session, item);
  if (imageCache[cacheKey]?.url && canonicalImageUrl(imageCache[cacheKey].url) === canonicalImageUrl(failedUrl)) {
    delete imageCache[cacheKey];
    saveImageCache();
  }

  item.image = { status: "idle", url: "", source: "" };
  saveState();
  render();
  hydrateCurrentSession();
}

function handlePointerDown(event) {
  if (!state.session || state.view !== "ranking" || event.pointerType === "mouse") return;
  const card = event.target.closest(".choice-card[data-choice]");
  if (!card) return;
  touchStart = {
    x: event.clientX,
    y: event.clientY,
    pointerId: event.pointerId,
    side: card.dataset.choice,
    card,
    dragging: false,
    captured: false
  };
}

function handlePointerMove(event) {
  if (!touchStart || event.pointerId !== touchStart.pointerId || !touchStart.card) return;
  const dx = event.clientX - touchStart.x;
  const dy = event.clientY - touchStart.y;
  const horizontal = Math.abs(dx);
  const vertical = Math.abs(dy);
  if (!touchStart.dragging && horizontal < 8 && vertical < 8) return;
  if (vertical > horizontal * 1.2) {
    resetTouchDrag();
    return;
  }

  event.preventDefault();
  if (!touchStart.captured) {
    try {
      touchStart.card.setPointerCapture?.(event.pointerId);
      touchStart.captured = true;
    } catch {
      // Synthetic pointer events and some older browsers may not allow capture here.
    }
  }
  touchStart.dragging = true;
  const towardOther = touchStart.side === "left" ? Math.max(0, dx) : Math.min(0, dx);
  const clamped = Math.max(-140, Math.min(140, towardOther));
  const rotate = Math.max(-5, Math.min(5, clamped / 24));
  touchStart.card.style.setProperty("--drag-x", `${clamped}px`);
  touchStart.card.style.setProperty("--drag-rotate", `${rotate}deg`);
  touchStart.card.classList.toggle("is-dragging", Math.abs(clamped) >= 1);
  touchStart.card.classList.toggle("is-drag-ready", Math.abs(towardOther) >= SWIPE_THRESHOLD);
}

function handlePointerUp(event) {
  if (!touchStart || !state.session || state.view !== "ranking") {
    resetTouchDrag();
    return;
  }
  const dx = event.clientX - touchStart.x;
  const dy = event.clientY - touchStart.y;
  const side = touchStart.side;
  const movedTowardOther = side === "left" ? dx > 0 : dx < 0;
  const choseDraggedCard = movedTowardOther && Math.abs(dx) >= SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy) * 1.2;
  resetTouchDrag();
  if (!choseDraggedCard) return;

  suppressNextClick = true;
  window.setTimeout(() => {
    suppressNextClick = false;
  }, 350);
  chooseSide(side);
}

function resetTouchDrag() {
  if (touchStart?.card) {
    touchStart.card.classList.remove("is-dragging", "is-drag-ready");
    touchStart.card.style.removeProperty("--drag-x");
    touchStart.card.style.removeProperty("--drag-rotate");
    try {
      touchStart.card.releasePointerCapture?.(touchStart.pointerId);
    } catch {
      // Pointer capture may already be gone.
    }
  }
  touchStart = null;
}

function isTypingTarget(target) {
  const tag = target?.tagName?.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable;
}

function getInitialTheme() {
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

function normalizeTheme(theme) {
  return theme === "dark" ? "dark" : "light";
}

function applyTheme() {
  document.documentElement.dataset.theme = normalizeTheme(state.theme);
}

function resolverSourceOrder() {
  return DEFAULT_RESOLVER_ORDER;
}

function normalizeImageMode(mode) {
  return mode === "games" ? "games" : "media";
}

function imageCacheKey(session, item) {
  return JSON.stringify([session.imageMode, item.name.toLocaleLowerCase()]);
}

function setImageMode(value) {
  const mode = normalizeImageMode(value);
  state.imageMode = mode;
  if (state.view === "results" && state.session.imageMode !== mode) {
    hydrationRun += 1;
    state.session.imageMode = mode;
    resetSessionImages(state.session);
  }
  saveState();
  render();
  if (state.view === "results") hydrateCurrentSession();
  document.querySelector("#imageModeInput")?.focus();
}

function setTmdbCredential(value, forceRefetch = false) {
  const nextCredential = cleanImportedText(value);
  if (state.tmdbCredential === nextCredential && !forceRefetch) return;
  state.tmdbCredential = nextCredential;
  if (lastRefetchedTmdbCredential === nextCredential) {
    saveState();
    render();
    return;
  }
  lastRefetchedTmdbCredential = nextCredential;
  hydrationRun += 1;
  imageCache = {};
  try {
    localStorage.removeItem(IMAGE_CACHE_KEY);
  } catch {
    // Cache invalidation is best-effort.
  }
  resetSessionImages(state.session);
  saveState();
  render();
  hydrateCurrentSession();
  showToast("TMDB key updated. Re-fetching thumbnails.");
}

function updateSetupCount() {
  const input = document.querySelector("#itemsInput");
  const countEl = document.querySelector("#itemCount");
  const statusEl = document.querySelector("#setupStatus");
  const startButton = document.querySelector('[data-action="start"]');
  const count = parseItems(input ? input.value : state.draftItems).length;

  if (countEl) countEl.textContent = `${count} ready`;
  if (statusEl) statusEl.textContent = count < 2 ? "Add at least two unique items." : `${count} items will be ranked.`;
  if (startButton) startButton.disabled = count < 2;
}

function updateAppendStatus() {
  if (!state.session) return;
  const input = document.querySelector("#appendItemsInput");
  const statusEl = document.querySelector("#appendStatus");
  const appendButton = document.querySelector('[data-action="append-items"]');
  const parsed = parseItems(input ? input.value : state.appendItems);
  const existing = new Set(state.session.items.map((item) => item.name.toLocaleLowerCase()));
  const newCount = parsed.filter((name) => !existing.has(name.toLocaleLowerCase())).length;
  const duplicateCount = parsed.length - newCount;

  if (statusEl) {
    statusEl.textContent = parsed.length
      ? `${newCount} new${duplicateCount ? `, ${duplicateCount} already ranked` : ""}`
      : "Add one item per line.";
  }
  if (appendButton) appendButton.disabled = newCount < 1;
}

function appendItemsToRanking() {
  const session = state.session;
  if (!session?.complete) {
    showToast("Finish the current ranking before adding more items.");
    return;
  }

  const input = document.querySelector("#appendItemsInput");
  const names = parseItems(input?.value || state.appendItems);
  const existing = new Set(session.items.map((item) => item.name.toLocaleLowerCase()));
  const newNames = names.filter((name) => !existing.has(name.toLocaleLowerCase()));
  if (!newNames.length) {
    showToast(names.length ? "Those items are already ranked." : "Add at least one new item.");
    updateAppendStatus();
    return;
  }

  const newItems = newNames.map(createItem);
  session.items.push(...newItems);
  session.queue.push(...newItems.map((item) => item.id));
  session.insertion = null;
  session.complete = false;
  session.completedAt = null;
  session.history = [];
  state.appendItems = "";
  state.previewItemId = null;
  state.resultView = "list";
  state.view = "ranking";
  prepareSession(session);
  saveState();
  render();
  hydrateCurrentSession();
  showToast(`Added ${newItems.length} item${newItems.length === 1 ? "" : "s"} to place.`);
}

function startRanking() {
  const input = document.querySelector("#itemsInput");
  const promptInput = document.querySelector("#promptInput");
  const names = parseItems(input?.value || state.draftItems);
  if (names.length < 2) {
    showToast("Add at least two unique items.");
    return;
  }

  state.draftItems = names.join("\n");
  state.prompt = (promptInput?.value || state.prompt || "").trim();
  state.appendItems = "";
  state.previewItemId = null;
  state.resultView = "list";
  state.session = createSession(names, state.prompt);
  state.view = "ranking";
  saveState();
  render();
  hydrateCurrentSession();
}

function createSession(names, prompt) {
  const items = names.map(createItem);
  const ids = items.map((item) => item.id);
  const session = {
    id: makeId(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    prompt: prompt || "",
    imageMode: state.imageMode,
    items,
    ranking: ids.slice(0, 1),
    queue: ids.slice(1),
    insertion: null,
    comparisons: 0,
    complete: items.length <= 1,
    completedAt: null,
    history: []
  };
  prepareSession(session);
  return session;
}

function createItem(name) {
  return {
    id: makeId(),
    name,
    image: { status: "idle", url: "", source: "" }
  };
}

function prepareSession(session) {
  if (!session || session.complete) return;

  while (!session.complete) {
    if (!session.insertion) {
      const nextId = session.queue.shift();
      if (!nextId) {
        session.complete = true;
        session.completedAt = session.completedAt || new Date().toISOString();
        state.view = "results";
        return;
      }
      session.insertion = {
        itemId: nextId,
        low: 0,
        high: session.ranking.length,
        candidateIndex: null
      };
    }

    if (session.insertion.low >= session.insertion.high) {
      session.ranking.splice(session.insertion.low, 0, session.insertion.itemId);
      session.insertion = null;
      continue;
    }

    session.insertion.candidateIndex = Math.floor((session.insertion.low + session.insertion.high) / 2);
    return;
  }
}

function currentPair(session) {
  prepareSession(session);
  if (!session || session.complete || !session.insertion) return null;
  const inserted = itemById(session, session.insertion.itemId);
  const candidate = itemById(session, session.ranking[session.insertion.candidateIndex]);
  if (!inserted || !candidate) return null;
  const insertedLeft = session.comparisons % 2 === 0;
  return insertedLeft
    ? { left: inserted, right: candidate }
    : { left: candidate, right: inserted };
}

function chooseSide(side) {
  if (pendingSide || !state.session || state.view !== "ranking") return;
  const pair = currentPair(state.session);
  if (!pair) return;
  const winner = side === "left" ? pair.left : pair.right;

  pendingSide = side;
  render();
  window.clearTimeout(transitionTimer);
  transitionTimer = window.setTimeout(() => {
    applyChoice(winner.id);
    pendingSide = null;
    saveState();
    render();
    hydrateCurrentSession();
  }, 130);
}

function applyChoice(winnerId) {
  const session = state.session;
  if (!session?.insertion) return;
  session.history.push(snapshotProgress(session));
  if (session.history.length > 100) session.history.shift();

  const insertion = session.insertion;
  const insertedWon = winnerId === insertion.itemId;
  if (insertedWon) {
    insertion.high = insertion.candidateIndex;
  } else {
    insertion.low = insertion.candidateIndex + 1;
  }
  session.comparisons += 1;
  prepareSession(session);
}

function undoComparison() {
  const session = state.session;
  if (!session?.history.length || pendingSide) return;
  const previous = session.history.pop();
  session.ranking = previous.ranking;
  session.queue = previous.queue;
  session.insertion = previous.insertion;
  session.comparisons = previous.comparisons;
  session.complete = false;
  session.completedAt = null;
  state.view = "ranking";
  saveState();
  render();
}

function snapshotProgress(session) {
  return {
    ranking: [...session.ranking],
    queue: [...session.queue],
    insertion: session.insertion ? { ...session.insertion } : null,
    comparisons: session.comparisons
  };
}

function setResultView(view) {
  state.resultView = view;
  saveState();
  render();
}

function openJsonImport() {
  document.querySelector("#jsonImportInput")?.click();
}

async function importJsonFile(file) {
  if (!file) return;
  try {
    const payload = JSON.parse(await file.text());
    const session = sessionFromImportPayload(payload);
    state.draftItems = session.items.map((item) => item.name).join("\n");
    state.prompt = session.prompt || "";
    state.imageMode = session.imageMode;
    state.appendItems = "";
    state.session = session;
    state.previewItemId = session.ranking[0] || session.items[0]?.id || null;
    state.resultView = "list";
    state.view = session.complete ? "results" : "ranking";
    rememberImportedImages(session);
    saveState();
    render();
    hydrateCurrentSession();
    showToast(session.complete ? `Imported ${session.items.length} ranked items.` : `Imported ${session.items.length} items in progress.`);
  } catch {
    showToast("Could not import JSON. Use a Pairwise Ranker JSON export.");
  }
}

function sessionFromImportPayload(payload) {
  if (payload?.session?.items) {
    return sessionFromSnapshot(payload.session, payload.prompt || "");
  }
  return sessionFromRankingPayload(payload);
}

function sessionFromRankingPayload(payload) {
  const rows = Array.isArray(payload?.ranking) ? payload.ranking : [];
  const seen = new Set();
  const sortedRows = rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => numericValue(a.row?.rank, a.index + 1) - numericValue(b.row?.rank, b.index + 1) || a.index - b.index);
  const items = [];

  for (const { row } of sortedRows) {
    const name = cleanImportedName(row?.name || row?.title || row?.item);
    const key = name.toLocaleLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    items.push({
      id: makeId(),
      name,
      image: importedImage(row)
    });
  }

  if (!items.length) {
    throw new Error("No ranking items in JSON.");
  }

  const now = new Date().toISOString();
  return {
    id: makeId(),
    createdAt: importedDate(payload?.createdAt, now),
    updatedAt: now,
    prompt: cleanImportedText(payload?.prompt),
    imageMode: normalizeImageMode(payload?.imageMode),
    items,
    ranking: items.map((item) => item.id),
    queue: [],
    insertion: null,
    comparisons: numericValue(payload?.comparisons, Math.max(0, items.length - 1)),
    complete: true,
    completedAt: importedDate(payload?.completedAt || payload?.exportedAt, now),
    history: []
  };
}

function sessionFromSnapshot(rawSession, fallbackPrompt = "") {
  const rawItems = Array.isArray(rawSession?.items) ? rawSession.items : [];
  const idMap = new Map();
  const seenNames = new Set();
  const items = [];

  for (const rawItem of rawItems) {
    const name = cleanImportedName(rawItem?.name);
    const key = name.toLocaleLowerCase();
    if (!name || seenNames.has(key)) continue;
    seenNames.add(key);
    const id = makeId();
    idMap.set(String(rawItem.id || id), id);
    items.push({
      id,
      name,
      image: importedImage(rawItem),
      failedImageUrls: importedStringList(rawItem?.failedImageUrls).slice(-8)
    });
  }

  if (!items.length) {
    throw new Error("No session items in JSON.");
  }

  const allIds = items.map((item) => item.id);
  let ranking = mapImportedIds(rawSession?.ranking, idMap).filter((id) => allIds.includes(id));
  if (!ranking.length) ranking = [allIds[0]];

  let insertion = importedInsertion(rawSession?.insertion, idMap, ranking.length);
  const insertionId = insertion?.itemId || "";
  let queue = mapImportedIds(rawSession?.queue, idMap)
    .filter((id) => allIds.includes(id) && !ranking.includes(id) && id !== insertionId);

  for (const id of allIds) {
    if (!ranking.includes(id) && !queue.includes(id) && id !== insertionId) {
      queue.push(id);
    }
  }

  let complete = rawSession?.complete === true;
  if (complete) {
    ranking = [...ranking, ...allIds.filter((id) => !ranking.includes(id))];
    queue = [];
    insertion = null;
  } else if (!insertion && !queue.length && ranking.length < allIds.length) {
    queue = allIds.filter((id) => !ranking.includes(id));
  } else if (ranking.length === allIds.length) {
    complete = true;
    queue = [];
    insertion = null;
  }

  const now = new Date().toISOString();
  return {
    id: makeId(),
    createdAt: importedDate(rawSession?.createdAt, now),
    updatedAt: now,
    prompt: cleanImportedText(rawSession?.prompt || fallbackPrompt),
    imageMode: normalizeImageMode(rawSession?.imageMode),
    items,
    ranking,
    queue,
    insertion,
    comparisons: numericValue(rawSession?.comparisons, 0),
    complete,
    completedAt: complete ? importedDate(rawSession?.completedAt, now) : null,
    history: []
  };
}

function clearSetup() {
  state.draftItems = "";
  state.appendItems = "";
  state.prompt = "";
  state.session = null;
  state.previewItemId = null;
  state.view = "setup";
  saveState();
  render();
}

function resetSession() {
  if (!state.session) {
    clearSetup();
    return;
  }
  const names = state.session.items.map((item) => item.name).join("\n");
  state.draftItems = names || state.draftItems;
  state.prompt = state.session.prompt || state.prompt;
  state.appendItems = "";
  state.session = null;
  state.previewItemId = null;
  state.view = "setup";
  saveState();
  render();
  showToast("Ranking reset.");
}

function parseItems(raw) {
  const seen = new Set();
  return String(raw || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim())
    .filter(Boolean)
    .filter((name) => {
      const key = name.toLocaleLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function importedImage(source = {}) {
  const image = source.image || {};
  const url = cleanImportedText(source.imageUrl || source.url || image.url);
  const imageSource = cleanImportedText(source.imageSource || source.source || image.source);
  if (!url) return { status: "idle", url: "", source: "" };
  const imported = {
    status: "loaded",
    url,
    source: imageSource || "Imported JSON"
  };
  if (source.imageEntity || image.entity) imported.entity = source.imageEntity || image.entity;
  if (Number.isFinite(image.confidence)) imported.confidence = image.confidence;
  if (Array.isArray(image.alternatives)) imported.alternatives = image.alternatives.slice(0, 5);
  if (cleanImportedText(image.title)) imported.title = cleanImportedText(image.title);
  if (cleanImportedText(image.match)) imported.match = cleanImportedText(image.match);
  if (Number.isFinite(image.matchScore)) imported.matchScore = image.matchScore;
  return imported;
}

function importedInsertion(insertion, idMap, rankingLength) {
  if (!insertion?.itemId) return null;
  const itemId = idMap.get(String(insertion.itemId));
  if (!itemId) return null;
  const low = clampInteger(insertion.low, 0, rankingLength);
  const high = clampInteger(insertion.high, low, rankingLength);
  return {
    itemId,
    low,
    high,
    candidateIndex: clampInteger(insertion.candidateIndex, low, Math.max(low, high - 1))
  };
}

function rememberImportedImages(session) {
  let changed = false;
  for (const item of session.items) {
    if (!item.image?.url) continue;
    imageCache[imageCacheKey(session, item)] = item.image;
    changed = true;
  }
  if (changed) saveImageCache();
}

function mapImportedIds(ids, idMap) {
  if (!Array.isArray(ids)) return [];
  const seen = new Set();
  return ids
    .map((id) => idMap.get(String(id)))
    .filter(Boolean)
    .filter((id) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

function importedStringList(values) {
  return Array.isArray(values) ? values.map(cleanImportedText).filter(Boolean) : [];
}

function cleanImportedName(value) {
  return cleanImportedText(value).replace(/\s+/g, " ").trim();
}

function cleanImportedText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function numericValue(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clampInteger(value, min, max) {
  const number = Math.round(numericValue(value, min));
  return Math.max(min, Math.min(max, number));
}

function importedDate(value, fallback) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

async function hydrateCurrentSession() {
  const session = state.session;
  if (!session) return;
  const runId = hydrationRun;
  const items = session.items.filter((item) => !item.image?.url && item.image?.status !== "loading" && shouldHydrateImage(item));
  if (!items.length) return;
  let index = 0;
  const workerCount = Math.min(4, items.length);

  async function worker() {
    while (index < items.length && runId === hydrationRun && state.session === session) {
      const item = items[index++];
      if (item.image?.url || item.image?.status === "loading" || !shouldHydrateImage(item)) continue;
      await hydrateItem(session, item, runId);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, worker));
}

function shouldHydrateImage(item) {
  if (item.image?.status !== "missing") return true;
  const attemptedAt = new Date(item.image?.attemptedAt || 0).getTime();
  return !Number.isFinite(attemptedAt) || Date.now() - attemptedAt >= MISSING_IMAGE_RETRY_MS;
}

async function hydrateItem(session, item, runId) {
  const cacheKey = imageCacheKey(session, item);
  const failedUrls = item.failedImageUrls || [];
  if (imageCache[cacheKey]) {
    const cachedUrlFailed = imageCache[cacheKey].url && failedUrls
      .map(canonicalImageUrl)
      .includes(canonicalImageUrl(imageCache[cacheKey].url));
    if (!imageCache[cacheKey].url || cachedUrlFailed || isLikelyWrongImage(item.name, imageCache[cacheKey])) {
      delete imageCache[cacheKey];
      saveImageCache();
    } else {
      item.image = imageCache[cacheKey];
      saveState();
      render();
      return;
    }
  }

  item.image = { status: "loading", url: "", source: "" };
  saveState();
  render();

  try {
    const image = await findImage(item.name, {
      skipUrls: failedUrls,
      imageMode: session.imageMode,
      sourceOrder: resolverSourceOrder(),
      tmdbCredential: state.tmdbCredential
    });
    if (runId !== hydrationRun || state.session?.id !== session.id) return;
    item.image = image || { status: "missing", url: "", source: "", attemptedAt: new Date().toISOString() };
    if (image?.url) {
      imageCache[cacheKey] = item.image;
    } else {
      delete imageCache[cacheKey];
    }
    saveImageCache();
    saveState();
    render();
  } catch {
    if (runId !== hydrationRun || state.session?.id !== session.id) return;
    item.image = { status: "error", url: "", source: "" };
    saveState();
    render();
  }
}

function copyResults() {
  const text = resultText();
  if (!text) return;
  navigator.clipboard
    ?.writeText(text)
    .then(() => showToast("Results copied."))
    .catch(() => {
      downloadText("pairwise-ranking.txt", text, "text/plain");
      showToast("Clipboard unavailable. Text file downloaded.");
    });
}

function downloadCsv() {
  const session = state.session;
  if (!session) return;
  const rows = [["rank", "name", "image_url", "image_source"]];
  session.ranking.forEach((id, index) => {
    const item = itemById(session, id);
    if (!item) return;
    rows.push([index + 1, item.name, item.image?.url || "", item.image?.source || ""]);
  });
  downloadText("pairwise-ranking.csv", rows.map(csvRow).join("\n"), "text/csv");
}

function downloadJson() {
  if (!state.session) return;
  const session = state.session;
  const payload = {
    format: "pairwise-ranker-export-v1",
    appVersion: APP_VERSION,
    exportedAt: new Date().toISOString(),
    hasTmdbCredential: Boolean(state.tmdbCredential),
    prompt: session.prompt || DEFAULT_PROMPT,
    imageMode: session.imageMode,
    complete: session.complete,
    comparisons: session.comparisons,
    ranking: session.ranking.map((id, index) => {
      const item = itemById(session, id);
      return {
        rank: index + 1,
        name: item?.name || "",
        imageUrl: item?.image?.url || "",
        imageSource: item?.image?.source || "",
        imageEntity: item?.image?.entity || null
      };
    }),
    remainingItemCount: session.queue.length + (session.insertion ? 1 : 0),
    session: exportSessionSnapshot(session)
  };
  downloadText("pairwise-ranking.json", JSON.stringify(payload, null, 2), "application/json");
}

function exportSessionSnapshot(session) {
  return {
    id: session.id,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    prompt: session.prompt || "",
    imageMode: session.imageMode,
    hasTmdbCredential: Boolean(state.tmdbCredential),
    items: session.items.map((item) => ({
      id: item.id,
      name: item.name,
      image: {
        status: item.image?.status || "idle",
        url: item.image?.url || "",
        source: item.image?.source || "",
        title: item.image?.title || "",
        match: item.image?.match || "",
        matchScore: Number.isFinite(item.image?.matchScore) ? item.image.matchScore : null,
        confidence: Number.isFinite(item.image?.confidence) ? item.image.confidence : null,
        entity: item.image?.entity || null,
        alternatives: Array.isArray(item.image?.alternatives) ? item.image.alternatives.slice(0, 5) : []
      },
      failedImageUrls: importedStringList(item.failedImageUrls)
    })),
    ranking: [...session.ranking],
    queue: [...session.queue],
    insertion: session.insertion ? { ...session.insertion } : null,
    comparisons: session.comparisons,
    complete: session.complete,
    completedAt: session.completedAt,
    remainingItemCount: session.queue.length + (session.insertion ? 1 : 0)
  };
}

function resultText() {
  const session = state.session;
  if (!session) return "";
  return session.ranking
    .map((id, index) => {
      const item = itemById(session, id);
      return item ? `${index + 1}. ${item.name}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

function downloadText(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function csvRow(values) {
  return values
    .map((value) => {
      const text = String(value ?? "");
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    })
    .join(",");
}

function itemById(session, id) {
  return session?.items.find((item) => item.id === id) || null;
}

function imageStatusText(item) {
  if (item.image?.status === "loaded" && item.image.source) return item.image.source;
  if (item.image?.status === "loading") return "Loading image";
  if (item.image?.status === "missing") return "No public thumbnail";
  if (item.image?.status === "error") return "Image unavailable";
  return "Image queued";
}

function makeId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function initials(name) {
  const parts = String(name)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const chars = parts.length > 1 ? [parts[0][0], parts[1][0]] : [parts[0]?.[0] || "?"];
  return chars.join("").toLocaleUpperCase();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/`/g, "&#096;");
}

function showToast(message) {
  if (!app) return;
  app.dataset.toast = message;
  render();
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    delete app.dataset.toast;
    render();
  }, 2600);
}
