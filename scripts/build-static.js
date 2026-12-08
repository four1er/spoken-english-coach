// Build the static (GitHub Pages) version into dist/.
// Zero dependencies. Dialogue/TED catalog data is derived from content.js
// at build time — no hand-duplicated content, no TED transcript text.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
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

// Cache-bust asset URLs with a content hash so browsers pick up new
// CSS/JS immediately instead of serving the 10-minute Pages cache.
const hash = crypto.createHash("sha256");
for (const name of ["styles.css", "app.js", "timing.js", "wav.js", "content-data.js"]) {
  hash.update(fs.readFileSync(path.join(dist, name)));
}
const version = hash.digest("hex").slice(0, 10);
const indexPath = path.join(dist, "index.html");
let index = fs.readFileSync(indexPath, "utf8");
for (const name of ["styles.css", "app.js", "timing.js", "wav.js", "content-data.js"]) {
  index = index.split(`"${name}"`).join(`"${name}?v=${version}"`);
}
fs.writeFileSync(indexPath, index);

console.log(`Static build done: dist/ (${dialogues.length} dialogues, ${tedCatalog.length} TED catalog entries)`);
