import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = (event, data = {}) =>
  appendFileSync(
    process.env.SESS_PROBE_LOG,
    JSON.stringify({ event, ...data }) + "\n",
  );
log("child-start", {
  cwd: process.cwd(),
  tty: !!process.stdin.isTTY,
  raw: !!process.stdin.isRaw,
  bindings: [
    "SESS_SESSION_ID",
    "CODEX_THREAD_ID",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
  ].filter((key) => process.env[key]),
});
console.log("SESS_CHILD_READY：输入中文，输入 exit 退出或按 Ctrl+C。");
const input = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});
input.on("line", (line) => {
  log("child-line", { line });
  if (line === "exit") input.close();
  else console.log(`CHILD_ECHO: ${line}`);
});
input.on("SIGINT", () => {
  log("child-interrupt");
  input.close();
});
