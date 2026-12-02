import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Transcript } from "../src/types.js";

// Set SESS_BENCH_SOURCE to compare another checkout. No source conversation text is printed.
const root = resolve(process.env.SESS_BENCH_SOURCE ?? ".");
const { SessionService } = await import(
  pathToFileURL(join(root, "src/service.ts")).href
);
const { config } = await import(
  pathToFileURL(join(root, "src/config.ts")).href
);
const { segmentTranscript } = await import(
  pathToFileURL(join(root, "src/segments.ts")).href
);
const temporary = await mkdtemp(join(tmpdir(), "sess-grep-benchmark-"));
try {
  if (process.argv.includes("--codex")) {
    const id = process.env.CODEX_THREAD_ID;
    if (!id) throw new Error("--codex requires CODEX_THREAD_ID");
    const execute = promisify(execFile);
    for (const name of ["fresh", "repeat", "snapshot"]) {
      const times: number[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const start = performance.now();
        const { stdout } = await execute(
          process.execPath,
          [
            "--import",
            "tsx",
            join(root, "src/cli.ts"),
            "--json",
            "--data-dir",
            join(temporary, `run-${attempt}`),
            "grep",
            `codex:${id}`,
            "sess",
            "--limit",
            "3",
            "--max-chars",
            "1500",
            ...(name === "snapshot" ? ["--no-refresh"] : []),
          ],
          { cwd: root, timeout: 60_000 },
        );
        const result = JSON.parse(stdout);
        if (!result.matches?.length) throw new Error("No benchmark matches");
        times.push(Math.round(performance.now() - start));
      }
      console.log(
        JSON.stringify({
          name,
          coldProcessMs: times,
          medianMs: [...times].sort((a, b) => a - b)[1],
        }),
      );
    }
  } else {
    const service = new SessionService(config({ dataDir: temporary }));
    const transcript: Transcript = {
      info: {
        source: "pi",
        nativeId: "benchmark",
        title: "benchmark",
        cwd: "/project",
        createdAt: 1,
        updatedAt: 2,
        locator: "fixture",
        stamp: "1",
      },
      messages: Array.from({ length: 300 }, (_, i) => ({
        nativeId: `m${i}`,
        seq: i + 1,
        role: "assistant",
        text: i === 299 ? "final marker-42" : "ordinary text",
        ts: i + 1,
        final: true,
        injected: false,
        active: true,
        branch: "main",
        tools: [],
        locator: `m${i}`,
      })),
      capabilities: { toolCalls: false, toolResults: false, branches: false },
    };
    try {
      service.store.put(transcript, segmentTranscript(transcript), "");
      for (const match of ["literal", "regex"]) {
        const start = performance.now();
        const result = await service.grep({
          session: "pi:benchmark",
          pattern: match === "regex" ? "marker-\\d+" : "marker-42",
          match,
          refresh: false,
        });
        if (result.matches?.[0]?.messageNumber !== 300)
          throw new Error("Missing final message");
        console.log(
          JSON.stringify({
            messages: 300,
            match,
            ms: Math.round(performance.now() - start),
          }),
        );
      }
    } finally {
      await service.close();
    }
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
