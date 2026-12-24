import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import {
  SessionService,
  type ReadOptions,
  type SearchOptions,
  type GrepOptions,
} from "../src/service.js";

test("retrieval rejects invalid and ignored parameters before contacting a source", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sess-parameters-"));
  const service = new SessionService(config({ dataDir: root }));
  t.after(async () => {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  });
  let sourceReads = 0;
  service.adapter = async () => {
    sourceReads++;
    throw new Error("must not contact source");
  };
  const reads: [ReadOptions, RegExp][] = [
    [{ message: NaN }, /message/],
    [{ message: 0 }, /message/],
    [{ from: 1.5 }, /from/],
    [{ limit: 101 }, /limit/],
    [{ maxChars: 40001 }, /maxChars/],
    [{ in: [] }, /in/],
    [{ view: "unknown" as any }, /view/],
    [{ role: "unknown" as any }, /role/],
    [{ branches: "unknown" as any }, /branches/],
    [{ ref: "unused", message: 1 }, /ref or message/],
    [{ tail: 1, limit: 1 }, /tail or limit/],
    [{ tail: 1, mergeTools: false }, /text messages/],
    [{ message: 1, role: "user" }, /timelines/],
    [{ message: 1, limit: 2 }, /timelines/],
    [{ from: 2, to: 1 }, /to must/],
    [{ context: 1 }, /context requires/],
    [{ view: "tools", tail: 1 }, /Tool reads/],
    [{ in: ["tool_calls"], textOnly: true }, /Tool reads/],
    [{ last: 2 }, /last applies to tool reads/],
    [{ view: "tools", ref: "r.unused", last: 2 }, /last uses|Reference/],
    [{ tool: ["bash"] }, /tool\/errorsOnly apply to tool reads/],
    [{ errorsOnly: true }, /tool\/errorsOnly apply to tool reads/],
  ];
  for (const [options, error] of reads)
    await assert.rejects(
      service.read({ session: "pi:absent", ...options }),
      error,
    );
  const searches: Partial<SearchOptions>[] = [
    { sources: [] },
    { limit: 21 },
    { in: [] },
    { scope: "all", cwd: "/project" },
    { in: ["tool_calls"], ops: true },
    { in: ["tool_results"], lexicalOnly: true },
    { in: ["tool_calls"], exact: true },
    { after: 2, before: 1 },
    { before: NaN },
  ];
  for (const options of searches)
    await assert.rejects(service.search({ query: "needle", ...options }));
  const greps: Partial<GrepOptions>[] = [
    { in: [] },
    { limit: 101 },
    { context: 11 },
    { match: "unknown" as any },
    { from: 0 },
    { from: 5, to: 2 },
  ];
  for (const options of greps)
    await assert.rejects(
      service.grep({ session: "pi:absent", pattern: "needle", ...options }),
      /in|limit|context|match|from|to/,
    );
  assert.equal(sourceReads, 0);
});
