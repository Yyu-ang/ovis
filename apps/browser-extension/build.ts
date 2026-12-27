import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(Bun.argv[2] === "--out" && Bun.argv[3] ? Bun.argv[3] : join(import.meta.dir, "dist"));
mkdirSync(out, { recursive: true });
const build = await Bun.build({
  entrypoints: ["worker.js", "popup.js"].map(file => join(import.meta.dir, file)),
  target: "browser", format: "esm", outdir: out,
});
if (!build.success) throw new AggregateError(build.logs);
for (const file of ["manifest.json", "popup.html"]) copyFileSync(join(import.meta.dir, file), join(out, file));
console.log("Load unpacked from " + out);
