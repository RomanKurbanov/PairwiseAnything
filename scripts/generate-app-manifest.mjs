import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const appFiles = [
  "index.html",
  "src/image-resolver.js",
  "src/main.js",
  "src/styles.css"
];

const hash = createHash("sha256");
for (const file of appFiles) {
  const content = await readFile(join(root, file));
  hash.update(file);
  hash.update("\0");
  hash.update(content);
  hash.update("\0");
}

const version = hash.digest("hex").slice(0, 16);
const manifest = {
  version,
  files: appFiles,
  assets: {
    styles: `./src/styles.css?v=${version}`,
    main: `./src/main.js?v=${version}`,
    resolver: `./src/image-resolver.js?v=${version}`
  }
};

await writeFile(join(root, "app-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Generated app-manifest.json ${version}`);
