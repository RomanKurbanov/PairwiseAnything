import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const chromium = findChromium();
const server = createServer(serveStatic);
let browser;
let userDataDir;

async function main() {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  try {
    userDataDir = await mkdtemp(join(tmpdir(), "pairwise-ranker-"));
    const browserWs = await launchChromium();
    const cdp = await Cdp.connect(browserWs);
    const target = await cdp.send("Target.createTarget", { url: "about:blank" });
    const attached = await cdp.send("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true
    });
    const sessionId = attached.sessionId;

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 700,
      deviceScaleFactor: 3,
      mobile: true
    }, sessionId);
    await navigate(cdp, sessionId, origin);
    await evaluate(cdp, sessionId, staleImageStateExpression());
    await waitFor(
      cdp,
      sessionId,
      `document.readyState === 'complete' && localStorage.getItem("pairwise-ranker-image-cache-app-version") === globalThis.__PAIRWISE_APP_VERSION__`
    );
    const invalidated = await evaluate(
      cdp,
      sessionId,
      `() => {
        const state = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1"));
        const cache = JSON.parse(localStorage.getItem("pairwise-ranker-image-cache-v5") || "{}");
        return {
          cacheKeys: Object.keys(cache),
          version: localStorage.getItem("pairwise-ranker-image-cache-app-version"),
          appVersion: globalThis.__PAIRWISE_APP_VERSION__,
          oldUrlsRemaining: state.session.items.some((item) => String(item.image?.url || "").includes("old-wikipedia")),
          staleSourcesRemaining: state.session.items.some((item) => String(item.image?.source || "").startsWith("Wikipedia:")),
          failedUrlsRemaining: state.session.items.some((item) => item.failedImageUrls?.length)
        };
      }`
    );
    assert.deepEqual(invalidated.cacheKeys, []);
    assert.equal(invalidated.version, invalidated.appVersion);
    assert.equal(invalidated.oldUrlsRemaining, false);
    assert.equal(invalidated.staleSourcesRemaining, false);
    assert.equal(invalidated.failedUrlsRemaining, false);

    await evaluate(cdp, sessionId, seedStorageExpression());
    await waitFor(cdp, sessionId, "document.readyState === 'complete' && document.querySelector('#itemsInput')");

    const run = await evaluate(
      cdp,
      sessionId,
      `async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const setInput = (selector, value) => {
          const node = document.querySelector(selector);
          node.value = value;
          node.dispatchEvent(new Event("input", { bubbles: true }));
        };

        const hasSampleButton = Boolean(document.querySelector('[data-action="load-sample"]'));
        const manifest = await fetch("./app-manifest.json?cache=browser-smoke").then((response) => response.json());
        const loadedStylesheet = [...document.styleSheets]
          .map((sheet) => sheet.href || "")
          .find((href) => href.includes("/src/styles.css"));
        const loadedMainModule = [...document.scripts]
          .map((script) => script.src || "")
          .find((src) => src.includes("/src/main.js"));
        const loadedResolverModule = performance.getEntriesByType("resource")
          .map((entry) => entry.name || "")
          .find((src) => src.includes("/src/image-resolver.js"));
        const initialTheme = document.documentElement.dataset.theme;
        document.querySelector('[data-action="toggle-theme"]').click();
        await sleep(80);
        const toggledTheme = document.documentElement.dataset.theme;
        const savedTheme = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1")).theme;
        const tmdbInputType = document.querySelector("#tmdbCredentialInput")?.type;
        const tmdbInputPlaceholder = document.querySelector("#tmdbCredentialInput")?.placeholder || "";
        document.querySelector("#tmdbCredentialInput").value = "local-test-token";
        document.querySelector("#tmdbCredentialInput").dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(80);
        const savedTmdbCredential = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1")).tmdbCredential;
        document.querySelector("#tmdbCredentialInput").value = "";
        document.querySelector("#tmdbCredentialInput").dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(80);
        const clearedTmdbCredential = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1")).tmdbCredential;

        setInput("#itemsInput", "Alpha\\nBravo\\nCharlie\\nDelta");
        setInput("#promptInput", "Pick one");
        document.querySelector('[data-action="start"]').click();
        await sleep(220);

        const leftRect = document.querySelector('[data-choice="left"]').getBoundingClientRect();
        const rightRect = document.querySelector('[data-choice="right"]').getBoundingClientRect();
        const hint = document.querySelector(".interaction-hint");
        const mobileLayout = {
          view: document.querySelector("#app")?.dataset.view,
          hintText: hint?.textContent || "",
          hintVisible: hint ? getComputedStyle(hint).display !== "none" : false,
          sideBySide: leftRect.right <= rightRect.left,
          cardsFitViewport: Math.max(leftRect.bottom, rightRect.bottom) <= window.innerHeight + 1
        };

        let firstLeftCard = document.querySelector('[data-choice="left"]');
        const firstLeftName = firstLeftCard.querySelector(".choice-name").textContent;
        let firstLeftRect = firstLeftCard.getBoundingClientRect();
        const startX = firstLeftRect.left + firstLeftRect.width / 2;
        const startY = firstLeftRect.top + firstLeftRect.height / 2;
        const firePointer = (target, type, x, y, pointerId = 21) => {
          target.dispatchEvent(new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            pointerId,
            pointerType: "touch",
            isPrimary: true
          }));
        };

        firePointer(firstLeftCard, "pointerdown", startX, startY, 31);
        await sleep(420);
        firePointer(firstLeftCard, "pointerup", startX, startY, 31);
        await sleep(40);
        const longPressChoice = {
          dragging: firstLeftCard.classList.contains("is-dragging"),
          dragReady: firstLeftCard.classList.contains("is-drag-ready")
        };

        firstLeftCard = document.querySelector('[data-choice="left"]');
        firstLeftRect = firstLeftCard.getBoundingClientRect();
        const dragStartX = firstLeftRect.left + firstLeftRect.width / 2;
        const dragStartY = firstLeftRect.top + firstLeftRect.height / 2;
        firePointer(firstLeftCard, "pointerdown", dragStartX, dragStartY);
        firePointer(firstLeftCard, "pointermove", dragStartX + 96, dragStartY + 2);
        const draggedCardTransform = getComputedStyle(firstLeftCard).transform;
        const dragReady = firstLeftCard.classList.contains("is-drag-ready");
        firePointer(firstLeftCard, "pointerup", dragStartX + 96, dragStartY + 2);
        await sleep(220);
        const savedAfterDrag = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1"));
        const winnerAfterDrag = savedAfterDrag.session.items.find((item) => item.id === savedAfterDrag.session.ranking[0])?.name;
        const cardDragChoice = {
          firstLeftName,
          winnerAfterDrag,
          dragReady,
          dragged: draggedCardTransform !== "none"
        };

        let guard = 0;
        while (document.querySelector('[data-choice="left"]') && guard < 12) {
          document.querySelector('[data-choice="left"]').click();
          await sleep(190);
          guard += 1;
        }

        const savedBeforeAppend = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1"));
        const rowsBeforeAppend = document.querySelectorAll(".ranking-row").length;
        setInput("#appendItemsInput", "Echo\\nAlpha");
        await sleep(80);
        const appendStatus = document.querySelector("#appendStatus")?.textContent || "";
        document.querySelector('[data-action="append-items"]').click();
        await sleep(220);
        const afterAppendStart = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1"));
        let appendGuard = 0;
        while (document.querySelector('[data-choice="left"]') && appendGuard < 8) {
          document.querySelector('[data-choice="left"]').click();
          await sleep(190);
          appendGuard += 1;
        }

        const saved = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1"));
        const rows = document.querySelectorAll(".ranking-row").length;
        document.querySelector('[data-action="view-cards"]').click();
        await sleep(80);
        const cards = document.querySelectorAll(".result-card").length;
        return {
          completeBeforeAppend: savedBeforeAppend.session.complete,
          rowsBeforeAppend,
          appendStatus,
          appendStartedRanking: afterAppendStart.view === "ranking" && afterAppendStart.session.complete === false,
          appendedItemCount: saved.session.items.length,
          appendedNames: saved.session.items.map((item) => item.name),
          complete: saved.session.complete,
          comparisons: saved.session.comparisons,
          rows,
          cards,
          title: document.querySelector("h1")?.textContent,
          initialTheme,
          toggledTheme,
          savedTheme,
          tmdbInputType,
          tmdbInputPlaceholder,
          savedTmdbCredential,
          clearedTmdbCredential,
          hasSampleButton,
          manifestVersion: manifest.version,
          loadedStylesheet,
          loadedMainModule,
          loadedResolverModule,
          appVersion: globalThis.__PAIRWISE_APP_VERSION__,
          mobileLayout,
          longPressChoice,
          cardDragChoice,
          body: document.body.textContent
        };
      }`
    );

    assert.equal(run.hasSampleButton, false);
    assert.match(run.manifestVersion, /^[a-f0-9]{16}$/);
    assert.equal(run.appVersion, run.manifestVersion);
    assert.match(run.loadedStylesheet, new RegExp(`[?&]v=${run.manifestVersion}(?:&|$)`));
    assert.match(run.loadedMainModule, new RegExp(`[?&]v=${run.manifestVersion}(?:&|$)`));
    assert.match(run.loadedResolverModule, new RegExp(`[?&]v=${run.manifestVersion}(?:&|$)`));
    assert.equal(run.mobileLayout.view, "ranking");
    assert.equal(run.mobileLayout.hintVisible, true);
    assert.match(run.mobileLayout.hintText, /drag/i);
    assert.equal(run.mobileLayout.sideBySide, true);
    assert.equal(run.mobileLayout.cardsFitViewport, true);
    assert.equal(run.longPressChoice.dragging, false);
    assert.equal(run.longPressChoice.dragReady, false);
    assert.equal(run.cardDragChoice.dragReady, true);
    assert.equal(run.cardDragChoice.dragged, true);
    assert.equal(run.cardDragChoice.winnerAfterDrag, run.cardDragChoice.firstLeftName);
    assert.equal(run.completeBeforeAppend, true);
    assert.equal(run.rowsBeforeAppend, 4);
    assert.match(run.appendStatus, /1 new, 1 already ranked/);
    assert.equal(run.appendStartedRanking, true);
    assert.equal(run.appendedItemCount, 5);
    assert.ok(run.appendedNames.includes("Echo"));
    assert.equal(run.complete, true);
    assert.equal(run.rows, 5);
    assert.equal(run.cards, 5);
    assert.match(run.body, /Ranking complete/);
    assert.match(run.title, /Pairwise Ranker/);
    assert.ok(run.comparisons >= 3);
    assert.notEqual(run.toggledTheme, run.initialTheme);
    assert.equal(run.savedTheme, run.toggledTheme);
    assert.equal(run.tmdbInputType, "password");
    assert.match(run.tmdbInputPlaceholder, /movies\/TV/i);
    assert.equal(run.savedTmdbCredential, "local-test-token");
    assert.equal(run.clearedTmdbCredential, "");

    await navigate(cdp, sessionId, origin);
    await waitFor(cdp, sessionId, "document.body.textContent.includes('Ranking complete')");
    const persisted = await evaluate(
      cdp,
      sessionId,
      `() => ({
        complete: JSON.parse(localStorage.getItem("pairwise-ranker-state-v1")).session.complete,
        theme: JSON.parse(localStorage.getItem("pairwise-ranker-state-v1")).theme,
        documentTheme: document.documentElement.dataset.theme,
        rows: document.querySelectorAll(".ranking-row").length,
        cards: document.querySelectorAll(".result-card").length,
        tmdbCredential: JSON.parse(localStorage.getItem("pairwise-ranker-state-v1")).tmdbCredential
      })`
    );

    assert.equal(persisted.complete, true);
    assert.equal(persisted.rows + persisted.cards, 5);
    assert.equal(persisted.theme, run.toggledTheme);
    assert.equal(persisted.documentTheme, run.toggledTheme);
    assert.equal(persisted.tmdbCredential, "");

    const imported = await evaluate(
      cdp,
      sessionId,
      `async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const payload = {
          exportedAt: "2026-08-07T00:00:00.000Z",
          prompt: "Imported prompt",
          complete: true,
          comparisons: 7,
          ranking: [
            {
              rank: 1,
              name: "Imported Alpha",
              imageUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'%3E%3Crect width='20' height='20' fill='white'/%3E%3C/svg%3E",
              imageSource: "Import Fixture"
            },
            {
              rank: 2,
              name: "Imported Beta",
              imageUrl: "",
              imageSource: ""
            }
          ],
          remainingItemCount: 0
        };
        const input = document.querySelector("#jsonImportInput");
        const transfer = new DataTransfer();
        transfer.items.add(new File([JSON.stringify(payload)], "pairwise-ranking.json", { type: "application/json" }));
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(260);
        const saved = JSON.parse(localStorage.getItem("pairwise-ranker-state-v1"));
        return {
          view: document.querySelector("#app")?.dataset.view,
          prompt: saved.session.prompt,
          complete: saved.session.complete,
          ranking: saved.session.ranking.map((id) => saved.session.items.find((item) => item.id === id)?.name),
          imageSource: saved.session.items.find((item) => item.name === "Imported Alpha")?.image?.source,
          draftItems: saved.draftItems,
          rowCount: document.querySelectorAll(".ranking-row").length,
          toast: document.querySelector(".toast")?.textContent || ""
        };
      }`
    );

    assert.equal(imported.view, "results");
    assert.equal(imported.prompt, "Imported prompt");
    assert.equal(imported.complete, true);
    assert.deepEqual(imported.ranking, ["Imported Alpha", "Imported Beta"]);
    assert.equal(imported.imageSource, "Import Fixture");
    assert.equal(imported.draftItems, "Imported Alpha\nImported Beta");
    assert.equal(imported.rowCount, 2);
    assert.match(imported.toast, /Imported 2 ranked items/);

    const gameMode = await evaluate(cdp, sessionId, `async () => {
      const readSession = () => JSON.parse(localStorage.getItem("pairwise-ranker-state-v1")).session;
      const before = readSession();
      const requests = [];
      // This fixture tests resolution metadata, not the external image CDN.
      document.addEventListener("error", (event) => {
        if (event.target.src?.startsWith("https://example.test/cover/")) event.stopPropagation();
      }, true);
      window.fetch = async (url) => {
        requests.push(new URL(url).hostname);
        const title = new URL(url).searchParams.get("title");
        return Response.json([{
          gameID: title,
          external: title,
          thumb: "https://example.test/cover/" + encodeURIComponent(title)
        }]);
      };
      const select = document.querySelector("#imageModeInput");
      select.value = "games";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const after = readSession();
      return {
        requests,
        beforeRanking: before.ranking,
        afterRanking: after.ranking,
        comparisons: after.comparisons,
        covers: after.items.map((item) => item.image.source),
        mode: after.imageMode,
        hasKeyField: Boolean(document.querySelector("#tmdbCredentialInput"))
      };
    }`);
    assert.deepEqual(gameMode.requests, ["www.cheapshark.com", "www.cheapshark.com"]);
    assert.deepEqual(gameMode.afterRanking, gameMode.beforeRanking);
    assert.equal(gameMode.comparisons, 7);
    assert.deepEqual(gameMode.covers, ["CheapShark: Imported Alpha", "CheapShark: Imported Beta"]);
    assert.equal(gameMode.mode, "games");
    assert.equal(gameMode.hasKeyField, false);

    await navigate(cdp, sessionId, origin);
    await waitFor(cdp, sessionId, "document.querySelector('#imageModeInput')?.value === 'games'");
    console.log("Browser smoke test passed: ranking, append, import, video game covers, and reload persistence work.");

    await cdp.close();
  } finally {
    await stopBrowser();
    await new Promise((resolve) => server.close(resolve));
    if (userDataDir) await rm(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_BIN,
    "/opt/homebrew/bin/chromium",
    "/usr/local/bin/chromium",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error("Chromium was not found. Set CHROMIUM_BIN to run this test.");
  return found;
}

async function launchChromium() {
  browser = spawn(
    chromium,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );

  let stderr = "";
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Chromium DevTools URL.")), 8000);
    browser.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browser.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early with code ${code}: ${stderr}`));
    });
    browser.on("error", reject);
  });
}

async function stopBrowser() {
  if (!browser || browser.exitCode !== null) return;
  browser.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    browser.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function navigate(cdp, sessionId, url) {
  await cdp.send("Page.navigate", { url }, sessionId);
  await waitFor(cdp, sessionId, "document.readyState === 'complete'");
}

async function waitFor(cdp, sessionId, condition, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await evaluate(cdp, sessionId, `() => Boolean(${condition})`);
    if (result) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(`Timed out waiting for: ${condition}`);
}

async function evaluate(cdp, sessionId, expression) {
  const wrapped = expression.trim().startsWith("(") || expression.trim().startsWith("async")
    ? `(${expression})()`
    : expression;
  const result = await cdp.send(
    "Runtime.evaluate",
    {
      expression: wrapped,
      awaitPromise: true,
      returnByValue: true
    },
    sessionId
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || "Browser evaluation failed.");
  }
  return result.result.value;
}

function seedStorageExpression() {
  const imageCache = Object.fromEntries(
    ["alpha", "bravo", "charlie", "delta"].map((name) => [
      name,
      { status: "missing", url: "", source: "" }
    ])
  );
  return `() => {
    localStorage.clear();
    localStorage.setItem("pairwise-ranker-image-cache-v5", ${JSON.stringify(JSON.stringify(imageCache))});
    localStorage.setItem("pairwise-ranker-image-cache-app-version", globalThis.__PAIRWISE_APP_VERSION__);
    location.reload();
  }`;
}

function staleImageStateExpression() {
  const staleState = {
    version: 1,
    theme: "dark",
    view: "results",
    draftItems: "Cache Probe Left\nCache Probe Right",
    prompt: "Pick one",
    resultView: "list",
    previewItemId: "cache-probe-left",
    session: {
      id: "cache-probe-session",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      prompt: "Pick one",
      items: [
        {
          id: "cache-probe-left",
          name: "Cache Probe Left",
          image: {
            status: "loaded",
            url: "https://example.test/old-wikipedia-left.jpg",
            source: "Wikipedia: Cache Probe Left"
          },
          failedImageUrls: ["https://example.test/failed-left.jpg"]
        },
        {
          id: "cache-probe-right",
          name: "Cache Probe Right",
          image: {
            status: "loaded",
            url: "https://example.test/old-wikipedia-right.jpg",
            source: "Wikipedia: Cache Probe Right"
          },
          failedImageUrls: ["https://example.test/failed-right.jpg"]
        }
      ],
      ranking: ["cache-probe-left", "cache-probe-right"],
      queue: [],
      insertion: null,
      comparisons: 1,
      complete: true,
      completedAt: "2026-01-01T00:00:00.000Z",
      history: []
    }
  };
  const staleImageCache = {
    "cache probe left": {
      status: "loaded",
      url: "https://example.test/old-wikipedia-left.jpg",
      source: "Wikipedia: Cache Probe Left"
    }
  };
  return `() => {
    localStorage.clear();
    localStorage.setItem("pairwise-ranker-state-v1", ${JSON.stringify(JSON.stringify(staleState))});
    localStorage.setItem("pairwise-ranker-image-cache-v5", ${JSON.stringify(JSON.stringify(staleImageCache))});
    localStorage.setItem("pairwise-ranker-image-cache-app-version", "stale-version");
    location.reload();
  }`;
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.ws.send(JSON.stringify(payload));
    return promise;
  }

  async close() {
    this.ws.close();
  }
}

await main();

async function serveStatic(request, response) {
  const url = new URL(request.url, "http://localhost");
  const cleanPath = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  let filePath = join(root, cleanPath === sep ? "index.html" : cleanPath);

  if (!filePath.startsWith(root)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const info = await stat(filePath);
    if (info.isDirectory()) filePath = join(filePath, "index.html");
    response.writeHead(200, { "content-type": contentType(filePath) });
    createReadStream(filePath).pipe(response);
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
}

function contentType(filePath) {
  const type = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".json": "application/json"
  }[extname(filePath)];
  return type || "application/octet-stream";
}
