import { copyFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire, isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join } from "node:path";
import { build } from "esbuild";
const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
rmSync(new URL("../dist/", import.meta.url), { recursive: true, force: true });
const result = spawnSync(
  process.execPath,
  [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"],
  { cwd: root, stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const sdk = dirname(
  fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
);
const bundled = await build({
  stdin: {
    contents: `export { parseSessionEntries, migrateSessionEntries } from ${JSON.stringify(join(sdk, "core/session-manager.js"))}; export { getAgentDir } from ${JSON.stringify(join(sdk, "config.js"))};`,
    resolveDir: root,
  },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  treeShaking: true,
  write: false,
  metafile: true,
  banner: { js: "// Pi session helpers (MIT). See THIRD_PARTY_NOTICES.md." },
  plugins: [
    {
      name: "session-helpers-only",
      setup(builder) {
        // The selected helpers need no third-party runtime imports. Keep unused SDK imports out.
        builder.onResolve({ filter: /^[^./]/ }, ({ path }) => {
          if (isAbsolute(path)) return;
          return {
            path,
            external: true,
            ...(!isBuiltin(path) ? { sideEffects: false } : {}),
          };
        });
      },
    },
  ],
});
for (const output of Object.values(bundled.metafile.outputs))
  for (const dependency of output.imports)
    if (!isBuiltin(dependency.path))
      throw new Error(
        `Pi helper requires an unexpected runtime dependency: ${dependency.path}`,
      );
writeFileSync(
  join(root, "dist/src/adapters/pi-sdk.js"),
  bundled.outputFiles[0].contents,
);
for (const entry of readdirSync(join(root, "src/adapters")))
  if (entry.endsWith(".json"))
    copyFileSync(
      join(root, "src/adapters", entry),
      join(root, "dist/src/adapters", entry),
    );
