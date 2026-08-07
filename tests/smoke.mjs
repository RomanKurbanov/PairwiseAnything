import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = createServer(serveStatic);

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;

try {
  const html = await fetch(`${origin}/`).then((response) => response.text());
  assert.match(html, /Pairwise Ranker/);
  assert.match(html, /app-manifest\.json/);
  assert.doesNotMatch(html, /<link[^>]+src\/styles\.css/);
  assert.doesNotMatch(html, /<script[^>]+src=["']\.\/src\/main\.js/);

  const manifest = await fetch(`${origin}/app-manifest.json?cache=test`).then((response) => response.json());
  assert.match(manifest.version, /^[a-f0-9]{16}$/);
  assert.equal(manifest.assets.styles, `./src/styles.css?v=${manifest.version}`);
  assert.equal(manifest.assets.main, `./src/main.js?v=${manifest.version}`);
  assert.equal(manifest.assets.resolver, `./src/image-resolver.js?v=${manifest.version}`);

  const script = await fetch(`${origin}/src/main.js`).then((response) => response.text());
  const resolver = await fetch(`${origin}/src/image-resolver.js`).then((response) => response.text());
  assert.match(script, /__PAIRWISE_APP_VERSION__/);
  assert.match(script, /__PAIRWISE_APP_ASSETS__/);
  assert.match(script, /image-resolver\.js\?v=/);
  assert.match(script, /IMAGE_CACHE_VERSION_KEY/);
  assert.match(script, /function createSession/);
  assert.match(script, /function applyChoice/);
  assert.match(script, /toggle-theme/);
  assert.match(script, /localStorage/);
  assert.match(resolver, /graphql\.anilist\.co/);
  assert.match(resolver, /api\.themoviedb\.org\/3\/search\/multi/);
  assert.match(resolver, /image\.tmdb\.org\/t\/p\/w780/);
  assert.doesNotMatch(resolver, /en\.wikipedia\.org\/w\/api\.php/);
  assert.doesNotMatch(resolver, /www\.wikidata\.org\/w\/api\.php/);
  assert.doesNotMatch(resolver, /api\.tvmaze\.com/);
  assert.doesNotMatch(resolver, /itunes\.apple\.com\/search/);
  assert.doesNotMatch(resolver, /commons\.wikimedia\.org\/w\/api\.php/);

  const styles = await fetch(`${origin}/src/styles.css`).then((response) => response.text());
  assert.match(styles, /\[data-theme="dark"\]/);
  assert.match(styles, /theme-switch/);
  assert.match(styles, /@media \(max-width: 820px\)/);
  assert.match(styles, /prefers-reduced-motion/);

  console.log("Smoke test passed: static files served and main app features are present.");
} finally {
  server.close();
}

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
