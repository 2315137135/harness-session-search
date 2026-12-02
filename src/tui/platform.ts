import { spawn } from "node:child_process";

export function resumeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of [
    "SESS_SESSION_ID",
    "CODEX_THREAD_ID",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
  ])
    delete result[key];
  return result;
}

async function commandCopy(
  command: string,
  args: string[],
  text: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      shell: false,
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 2000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(text);
  });
}

export async function copyCommand(text: string): Promise<"local" | "terminal"> {
  const env = process.env;
  const commands: [string, string[]][] =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [
            [
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
              ],
            ],
          ]
        : [
            ...(env.WAYLAND_DISPLAY
              ? [["wl-copy", ["--type", "text/plain"]] as [string, string[]]]
              : []),
            ...(env.DISPLAY
              ? [
                  ["xclip", ["-selection", "clipboard"]] as [string, string[]],
                  ["xsel", ["--clipboard", "--input"]] as [string, string[]],
                ]
              : []),
          ];
  let local = false;
  for (const [command, args] of commands) {
    if (await commandCopy(command, args, text)) {
      local = true;
      break;
    }
  }
  const remote = !!(
    env.SSH_CONNECTION ||
    env.SSH_CLIENT ||
    env.MOSH_CONNECTION ||
    env.SESS_CLIPBOARD_OSC52 === "1"
  );
  if (remote || (!local && !env.DISPLAY && !env.WAYLAND_DISPLAY)) {
    const encoded = Buffer.from(text).toString("base64");
    if (encoded.length > 100_000)
      throw new Error("命令超过终端剪贴板长度限制，请在元信息中复制");
    const sequence = `\x1b]52;c;${encoded}\x07`;
    process.stdout.write(
      env.TMUX
        ? `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`
        : sequence,
    );
    return "terminal";
  }
  if (local) return "local";
  throw new Error(
    "剪贴板不可用，请安装 wl-clipboard 或 xclip；按 m 查看完整命令",
  );
}
