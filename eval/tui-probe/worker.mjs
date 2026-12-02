import { parentPort } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../../dist/src/config.js";
import { SessionService } from "../../dist/src/service.js";

const service = new SessionService(config());
let activeController;
const fetchOriginal = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (activeController && String(input).includes("/api/embed")) {
    init = {
      ...init,
      signal: AbortSignal.any([
        activeController.signal,
        ...(init?.signal ? [init.signal] : []),
      ]),
    };
  }
  return fetchOriginal(input, init);
};
const summary = (result) =>
  result.results.map((hit) => ({
    title: hit.title,
    session: hit.sessionId,
    excerpt: hit.excerpt,
    cwd: hit.cwd,
    seq: hit.messageNumber,
  }));
parentPort.on("message", async (request) => {
  if (request.type === "cancel") {
    activeController?.abort();
    return;
  }
  try {
    if (request.type === "close") {
      await service.close();
      parentPort.postMessage({ type: "closed" });
      parentPort.close();
      return;
    }
    activeController = new AbortController();
    const controller = activeController;
    if (request.query === "!busy") {
      const start = performance.now();
      while (performance.now() - start < 800) {
        /* Controlled event-loop load in the worker. */
      }
    }
    const query = request.query === "!cold" ? "xmind" : request.query;
    const start = performance.now();
    if (process.env.SESS_PROBE_STAGED === "1") {
      const keyword = await service.search({
        query,
        scope: "all",
        limit: 5,
        lexicalOnly: true,
      });
      parentPort.postMessage({
        type: "partial",
        id: request.id,
        query: request.query,
        ms: performance.now() - start,
        hits: summary(keyword),
      });
      parentPort.postMessage({
        type: "semantic-wait",
        id: request.id,
        query: request.query,
      });
      await delay(request.query === "!cold" ? 1200 : 200, undefined, {
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
    }
    const result = await service.search({ query, scope: "all", limit: 5 });
    parentPort.postMessage({
      type: "result",
      id: request.id,
      query: request.query,
      ms: performance.now() - start,
      hits: summary(result),
      warnings: result.warnings,
    });
  } catch (error) {
    parentPort.postMessage({
      type: "result",
      id: request.id,
      query: request.query,
      error: error.message,
    });
  } finally {
    activeController = undefined;
  }
});
parentPort.postMessage({ type: "ready" });
