/** Compact tool records for navigation; refs retain access to the original payload. */
import type { RawMessage } from "./types.js";
import { clipWithCount } from "./presentation.js";

function object(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function toolPreview(raw: RawMessage, max = 400): string {
  const value = object(raw.text);
  let text: string;
  if (raw.part === "tool_calls") {
    const args = object(value.arguments ?? value.input ?? value.parameters);
    const name = value.tool ?? value.name ?? value.type ?? "tool";
    const command = value.command ?? args.command ?? args.cmd ?? args.code;
    const cwd = value.cwd ?? args.cwd ?? args.workdir;
    const path = args.path ?? args.file_path ?? args.filePath;
    text = `${name}${cwd ? ` cwd=${cwd}` : ""}: ${
      typeof command === "string"
        ? command
        : path !== undefined
          ? `${path}${args.offset !== undefined ? ` offset=${args.offset}` : ""}${args.limit !== undefined ? ` limit=${args.limit}` : ""}`
          : Object.keys(args).length
            ? JSON.stringify(args)
            : raw.text
    }`;
  } else if (raw.part === "tool_results") {
    const output =
      value.aggregatedOutput ?? value.output ?? value.result ?? value.content;
    const status =
      value.exitCode !== undefined
        ? `exit=${value.exitCode} `
        : value.is_error === true || value.success === false
          ? "error "
          : "";
    text =
      status +
      (typeof output === "string"
        ? output
        : output !== undefined
          ? JSON.stringify(output)
          : raw.text);
  } else {
    text = raw.text;
  }
  return clipWithCount(text.replace(/\s+/g, " ").trim(), max);
}
