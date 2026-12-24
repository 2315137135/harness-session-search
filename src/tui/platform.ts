import { spawn, type ChildProcess } from "node:child_process";

const STRIP_ENV = ["SESS_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID", "PI_SESSION_FILE"];
const WIN_CLIP =
  "[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())";

export function resumeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of STRIP_ENV) delete result[key];
  return result;
}
export async function runResumeChild(
  resume: { argv: string[]; cwd?: string },
  onSpawn: (child: ChildProcess | undefined) => void,
): Promise<string> {
  const { default: crossSpawn } = await import("cross-spawn");
  return new Promise((resolve) => {
    const child = crossSpawn(resume.argv[0], resume.argv.slice(1), {
      cwd: resume.cwd || process.cwd(),
      env: resumeEnvironment(process.env),
      stdio: "inherit",
      shell: false,
    });
    onSpawn(child);
    const done = (msg: string) => {
      onSpawn(undefined);
      resolve(msg);
    };
    child.once("error", (err) => done(`启动失败：${err.message}`));
    child.once("exit", (code, sig) =>
      done(
        sig
          ? `会话已退出 (${sig})`
          : code
            ? `会话已退出 (${code})`
            : "已返回 sess，搜索与阅读位置已保留",
      ),
    );
  });
}
function commandCopy(cmd: string, args: string[], text: string) {
  return new Promise<boolean>((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      shell: false,
    });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 2000);
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0));
    child.stdin.on("error", () => {});
    child.stdin.end(text);
  });
}
export async function copyCommand(text: string): Promise<"local" | "terminal"> {
  const env = process.env;
  const cmds: [string, string[]][] = [];
  if (process.platform === "darwin") cmds.push(["pbcopy", []]);
  else if (process.platform === "win32")
    cmds.push(["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_CLIP]]);
  else {
    if (env.WAYLAND_DISPLAY) cmds.push(["wl-copy", ["--type", "text/plain"]]);
    if (env.DISPLAY)
      cmds.push(["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]);
  }
  let local = false;
  for (const [cmd, args] of cmds) {
    if (await commandCopy(cmd, args, text)) {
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
    if (encoded.length > 100_000) throw new Error("命令超过终端剪贴板长度限制，请在元信息中复制");
    const seq = `\x1b]52;c;${encoded}\x07`;
    process.stdout.write(env.TMUX ? `\x1bPtmux;${seq.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : seq);
    return "terminal";
  }
  if (local) return "local";
  throw new Error("剪贴板不可用，请安装 wl-clipboard 或 xclip；按 m 查看完整命令");
}
