# sess TUI 技术验证

独立原型，验证渲染、异步检索、终端交接及剪贴板。正式 `sess` 入口不受影响。

依赖 Node 24、项目依赖、已构建的 `dist` 和 tmux；真实搜索读取当前 sess 索引。原型空查询使用合成会话，以便稳定检查长列表和中文预览。

```sh
npm run build
python3 eval/tui-probe/run.py --check
python3 eval/tui-probe/run.py --staged
```

`--check` 自动检查布局、滚动、中文粘贴、查询排队及子进程交接。交互运行结束时，先 Ctrl+C 退出应用，再在测试 shell 输入 `exit`；runner 随后销毁独立 tmux server。实验日志和文本截图写入 `eval/results/tui-probe-<时间>-<进程号>/`。

原型按键：Tab 切换焦点，↑↓选择或滚动，PageUp/PageDown 滚当前栏，Enter 进入详情，Esc 返回搜索。F6 启动回显子进程，F7/F8 分别打开配置的 Pi/Codex 测试会话，F9 记状态快照，F10 验证启动失败。它们是测试入口，正式产品按键见 [TUI 设计](../../docs/tui-design.md)。

`!busy` 在 worker 内产生 800 ms 同步负载，用于验证输入隔离。`--staged` 下，`!cold` 检索 `xmind` 并人为延迟语义阶段 1200 ms；普通查询延迟 200 ms，以观察关键词先返回及过时请求取消。日志中的耗时含这些等待，不能作为正常搜索性能数据。

HTTP 取消与隔离剪贴板可分别复验：

```sh
node --disable-warning=ExperimentalWarning eval/tui-probe/contracts.mjs
xvfb-run -a env -u WAYLAND_DISPLAY -u SSH_CONNECTION -u SSH_CLIENT -u MOSH_CONNECTION -u PI_CLIPBOARD_OSC52 node --disable-warning=ExperimentalWarning eval/tui-probe/contracts.mjs clipboard
```

剪贴板验证另需 Xvfb、xauth、xclip，在独立 X server 复制后读回，不写主桌面的剪贴板。HTTP 检查使用本地模拟嵌入服务，确认取消导致连接断开，且下一请求仍可完成。原型的 fetch 适配只用于验证；正式实现需显式传递 `AbortSignal`。

原生恢复使用隔离 fixture，通过 `--harnesses /absolute/path/harnesses.json` 传入；只打开测试历史，退出前不发送提示。配置形式：

```json
{
  "pi": {
    "command": "/absolute/path/pi",
    "args": ["--session", "/absolute/path/fixture.jsonl"],
    "cwd": "/absolute/path/test-cwd",
    "env": {}
  },
  "codex": {
    "command": "/absolute/path/codex",
    "args": ["resume", "fixture-session-id"],
    "cwd": "/absolute/path/test-cwd",
    "env": { "CODEX_HOME": "/absolute/path/isolated-codex-home" }
  }
}
```

`run.py --check` 不自动执行原生 CLI 的登录、信任及退出操作。这部分需在隔离 fixture 上人工核实历史显示和返回状态。未配置的 harness 在原型内提示不可用。
