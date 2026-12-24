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
export type Request =
  | { type: "search"; id: number; options: Query }
  | { type: "cancel" }
  | {
      type: "read";
      id: number;
      session: string;
      from: number;
      cursor?: string;
      full?: boolean;
    }
  | { type: "preview"; id: number; session: string }
  | { type: "info"; id: number; session: string }
  | {
      type: "message";
      id: number;
      session: string;
      message: number;
      cursor?: string;
    }
  | { type: "close" };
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
  | {
      type: "read" | "preview" | "info" | "message";
      id: number;
      result: Result;
    }
  | { type: "error"; id: number; error: string };
export type WorkerConfig = Config;
export function searchOptions(q: Query, signal: AbortSignal): SearchOptions {
  return {
    ...q,
    cwd: q.scope === "all" ? undefined : q.cwd,
    limit: 20,
    signal,
  };
}
