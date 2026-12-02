import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Embedder } from "../../dist/src/vectors.js";

if (process.argv[2] === "clipboard") {
  const { copyToClipboard } = await import("@earendil-works/pi-coding-agent");
  const text = "cd '/tmp/中文 空格' && pi --session '/tmp/fixture.jsonl'";
  await copyToClipboard(text);
  const actual = execFileSync("xclip", ["-selection", "clipboard", "-o"], {
    encoding: "utf8",
  });
  assert.equal(actual, text);
  console.log(
    JSON.stringify({
      check: "isolated X11 clipboard Unicode roundtrip",
      passed: true,
    }),
  );
} else {
  let arrived, disconnected;
  const started = new Promise((resolve) => {
    arrived = resolve;
  });
  const closed = new Promise((resolve) => {
    disconnected = resolve;
  });
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    if (++requests === 1) {
      response.on("close", disconnected);
      arrived();
    } else {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ embeddings: [[1, 0]] }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const originalFetch = globalThis.fetch;
  let controller = new AbortController();
  // Match the probe's adapter; the production API still needs an explicit signal.
  globalThis.fetch = (input, init) =>
    originalFetch(input, {
      ...init,
      signal: AbortSignal.any([
        controller.signal,
        ...(init?.signal ? [init.signal] : []),
      ]),
    });
  try {
    const embedder = new Embedder({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      model: "fixture",
      revision: "fixture",
      queryInstruction: "",
      enabled: true,
      batchTokens: 6000,
    });
    const pending = embedder.embed(["旧查询"]);
    const rejected = assert.rejects(
      pending,
      (error) => error.name === "AbortError",
    );
    await Promise.race([
      started,
      delay(3000).then(() => {
        throw new Error("HTTP request did not start");
      }),
    ]);
    const at = performance.now();
    controller.abort();
    await rejected;
    await Promise.race([
      closed,
      delay(3000).then(() => {
        throw new Error("Server did not observe disconnect");
      }),
    ]);
    const cancellationMs = performance.now() - at;
    controller = new AbortController();
    assert.deepEqual(await embedder.embed(["新查询"]), [[1, 0]]);
    console.log(
      JSON.stringify({
        check: "in-flight embedding HTTP canceled; next request works",
        passed: true,
        cancellationMs,
      }),
    );
  } finally {
    globalThis.fetch = originalFetch;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
