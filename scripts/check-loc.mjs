import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(readFileSync(join(root, "loc-limits.json"), "utf8"));

function walk(dir, excludeDirs = []) {
  const excluded = new Set(excludeDirs);
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (excluded.has(entry.name)) continue;
      out.push(...walk(join(dir, entry.name)));
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function countLines(filePath) {
  const text = readFileSync(filePath, "utf8");
  if (!text) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

const errors = [];
let grandTotal = 0;
let grandLimit = 0;

console.log("Zone LOC budget check:");
for (const [id, zone] of Object.entries(config.zones)) {
  const dir = join(root, zone.root);
  const all = walk(dir, zone.excludeDirs ?? []);
  const exts = new Set(zone.extensions);
  const codeFiles = all
    .filter((f) => exts.has(extname(f)))
    .map((f) => ({ path: relative(root, f), lines: countLines(f) }))
    .sort((a, b) => b.lines - a.lines);

  const total = codeFiles.reduce((sum, f) => sum + f.lines, 0);
  grandTotal += total;
  grandLimit += zone.maxTotalLines;
  const maxFile = codeFiles[0] ?? { path: "-", lines: 0 };
  const overZone = total > zone.maxTotalLines;
  const overFiles = codeFiles.filter((f) => f.lines > zone.maxFileLines);

  let assetNote = "";
  if (typeof zone.maxAssetBytes === "number") {
    const assets = all.filter((f) => extname(f) === ".json");
    const bytes = assets.reduce((sum, f) => sum + statSync(f).size, 0);
    assetNote = ` | json ${(bytes / 1024).toFixed(1)}/${(zone.maxAssetBytes / 1024).toFixed(0)} KiB`;
    if (bytes > zone.maxAssetBytes) {
      errors.push(
        `[${id}] JSON asset size ${bytes} bytes exceeds limit ${zone.maxAssetBytes} bytes`,
      );
    }
  }

  const ok = !overZone && overFiles.length === 0;
  const mark = ok ? "OK  " : "FAIL";
  console.log(
    `  ${mark} ${id.padEnd(9)} ${String(total).padStart(5)} / ${String(zone.maxTotalLines).padEnd(5)} lines (${codeFiles.length} files, max ${maxFile.lines} in ${maxFile.path})${assetNote}`,
  );

  if (overZone) {
    errors.push(
      `[${id}] total ${total} lines exceeds limit ${zone.maxTotalLines} (+${total - zone.maxTotalLines})`,
    );
  }
  for (const f of overFiles) {
    errors.push(
      `[${id}] ${f.path} has ${f.lines} lines, exceeds per-file limit ${zone.maxFileLines} (+${f.lines - zone.maxFileLines})`,
    );
  }
}

console.log(`  ---- total     ${String(grandTotal).padStart(5)} / ${grandLimit} lines`);

if (errors.length > 0) {
  console.error("\nLOC limit violations:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
