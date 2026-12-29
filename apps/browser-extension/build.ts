import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(Bun.argv[2] === "--out" && Bun.argv[3] ? Bun.argv[3] : join(import.meta.dir, "dist"));
mkdirSync(out, { recursive: true });
const build = await Bun.build({
  entrypoints: ["worker.js", "popup.js"].map(file => join(import.meta.dir, file)),
  target: "browser", format: "esm", outdir: out,
});
if (!build.success) throw new AggregateError(build.logs);
// The content script is injected with chrome.scripting as a classic script, so it bundles rrweb
// and the fixed site operations into one IIFE file.
const content = await Bun.build({
  entrypoints: [join(import.meta.dir, "content.js")],
  target: "browser", format: "iife", outdir: out,
});
if (!content.success) throw new AggregateError(content.logs);
// Chrome refuses to inject a content script whose bytes it cannot validate as UTF-8, and rrweb's
// bundle carries a U+FFFE sentinel. Escape every non-ASCII code unit; strings and regexes keep
// their meaning.
const contentFile = join(out, "content.js");
writeFileSync(contentFile, readFileSync(contentFile, "utf8")
  .replace(/[\u0080-\uFFFF]/g, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")));
for (const file of ["manifest.json", "popup.html"]) copyFileSync(join(import.meta.dir, file), join(out, file));
console.log("Load unpacked from " + out);
