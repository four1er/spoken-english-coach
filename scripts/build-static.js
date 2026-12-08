// Build the static (GitHub Pages) version into dist/.
// Zero dependencies. Dialogue/TED catalog data is derived from content.js
// at build time — no hand-duplicated content, no TED transcript text.
const fs = require("fs");
const path = require("path");
const { dialogues, tedCatalog } = require("../content");

const root = path.join(__dirname, "..");
const dist = path.join(root, "dist");
const pub = path.join(root, "public");

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

for (const name of fs.readdirSync(pub)) {
  const src = path.join(pub, name);
  if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(dist, name));
}

const data = { dialogues, tedCatalog };
fs.writeFileSync(
  path.join(dist, "content-data.js"),
  "window.__STATIC_MODE__=true;\nwindow.__CONTENT__=" + JSON.stringify(data) + ";\n"
);
fs.writeFileSync(path.join(dist, ".nojekyll"), "");

console.log(`Static build done: dist/ (${dialogues.length} dialogues, ${tedCatalog.length} TED catalog entries)`);
