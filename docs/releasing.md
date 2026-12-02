# 发布

需要 Node.js 24+。GitHub 和 npm 分别使用自己的登录账号；npm 账号需有 `package.json` 中包名对应 scope 的发布权限。

## 检查与打包

```sh
npm ci
npm run typecheck
npm test
npm run check:package
mkdir -p .release
npm pack --pack-destination .release
```

`check:package` 从真实 tarball 安装生产依赖，检查 CLI、索引和读取、配置、TUI worker，以及已安装依赖的漏洞。它也比较发布包内的 Pi 解析函数与原 SDK 对 v1、v2、v3 会话的迁移结果。构建发现解析函数新增了第三方运行依赖时会失败，需重新检查打包范围。

发布包包含编译后的程序、使用文档、skill 和许可；不包含源码测试、个人历史、实验标注、数据库或模型缓存。`.release/` 和 `eval/results/` 保留在本机。

## GitHub

先确定仓库名与可见性，并在 `package.json` 中设置对应的 `repository`、`homepage`、`bugs`。初次提交前检查 `git status --short` 和待提交文件；CI 在 Linux 和 macOS 上运行完整检查，在 Windows 上验证 Codex 导入、搜索、命令启动和安装包。

```sh
gh auth status
git add .
git commit -m "Release harness-session-search 0.1.1"
git branch -M main
gh repo create OWNER/REPOSITORY --public --source=. --remote=origin --push
```

仓库已存在时，设置正确的 `origin` 后执行 `git push -u origin main`。等待 CI 成功，再创建与版本一致的 tag 和 GitHub Release。

## npm

```sh
npm login
npm whoami
npm publish .release/harness-session-search-0.1.1.tgz --access public
```

账号启用双因素认证时按 npm 提示完成验证。后续版本先修改 `package.json` 和 lockfile 中的版本，再重新检查、打包；CLI 的版本号从包元数据读取。
