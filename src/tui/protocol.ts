import type { Config } from "../config.js";
import type { Result, SearchOptions, TimelineItem } from "../service.js";
import type { Source } from "../types.js";

export interface UserPrompt {
  seq: number;
  text: string;
}
export type PreviewItem = TimelineItem & {
  omittedBefore?: number;
  userPrompt?: UserPrompt;
};
export interface SessionRow {
  agent?: string | null;
  sessionId: string;
  title: string;
  cwd: string;
  updatedAt: number;
  messageNumber?: number;
  excerpt?: string;
  request?: { messageNumber: number; text: string };
}
export interface Query {
  agent?: string;
  query: string;
  cwd: string;
  scope: "cwd" | "all";
  sources?: Source[];
  ops: boolean;
}
export type RpcRequest =
  | { type: "preview"; session: string }
  | { type: "info"; session: string }
  | {
      type: "read";
      session: string;
      from: number;
      cursor?: string;
      full?: boolean;
    }
  | { type: "message"; session: string; message: number; cursor?: string };
export type Request =
  | { type: "search"; id: number; options: Query; immediate?: boolean }
  | { type: "cancel" }
  | { type: "close" }
  | (RpcRequest & { id: number });
export type Response =
  | { type: "ready"; agents: string[] }
  | { type: "closed" }
  | { type: "fatal"; error: string }
  | {
      type: "search";
      id: number;
      phase: "recent" | "keyword" | "semantic";
      rows: SessionRow[];
      ms: number;
      warnings?: string[];
    }
  | { type: RpcRequest["type"]; id: number; result: Result }
  | { type: "error"; id: number; error: string };
export type WorkerConfig = Config;
export const searchOptions = (q: Query, signal: AbortSignal): SearchOptions => ({
  ...q,
  cwd: q.scope === "all" ? undefined : q.cwd,
  limit: 20,
  signal,
});
