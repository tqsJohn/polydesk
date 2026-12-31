# PolyDesk

[Paseo](https://paseo.sh) 插件：用 git worktree 为多仓项目建立一组可重复使用的工作区。每个工作区包含全部仓库的一份工作目录，可以同时做几个需求，互不影响。

*A Paseo plugin that manages reusable git-worktree workspaces for projects made of multiple Git repositories. The UI and docs are in Chinese.*

目前是预发布版：只在 Linux（WSL2）与 Git 2.43.0 上实测过，手机原生 App 没有实测。

## 安装

需要 Paseo 0.22.4 或更高版本、Git 2.38 或更高版本。先在 Paseo 的 Settings → Plugins 打开 Enable plugins，然后执行：

```bash
paseo plugin add git:tqsJohn/polydesk
```

## 文档

- [功能与限制](OVERVIEW.md)
- [使用操作说明](doc/guide.md)：跟着一个例子从头做到尾
- [SOP](doc/sop.md)：每一步的规则与检查清单
- [设计规格书](doc/xuqiu.md)

## 开发

```bash
npm ci
npm run typecheck
npm test
```

## 许可证

[MIT](LICENSE)
