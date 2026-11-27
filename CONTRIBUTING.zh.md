# 贡献

[English](CONTRIBUTING.md) | 中文

## 为本分叉贡献

本仓库是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的社区分叉，发布非官方 Debian Linux 桌面安装包。它不是上游项目，也不代表 DeepSeek 的认可或支持。上游项目的 GitHub Discussions 在本分叉上并不存在，也不是这里的问题渠道。

- **问题与缺陷。** 先阅读 [SUPPORT.md](SUPPORT.md)，然后使用 Linux Issue 模板。安全问题的上报方式见 [SECURITY.md](SECURITY.md)，绝不要发在公开 Issue 里。
- **拉取请求。** 本分叉只评审属于分叉自有路径的改动：`apps/desktop/`、`.github/`、`scripts/`，以及 `COMMUNITY-LINUX.md` 等文档。五棵上游树（`packages/`、`vendor/`、`apps/cli/`、`apps/web/`、`apps/desktop-host/`）与固定发布版逐字节一致，插件与核心的修复属于上游。边界记录在[社区支持边界](COMMUNITY-LINUX.md#community-support-boundaries)。
- **检查。** 任何改动都必须让 `pnpm run verify-community-upstream`、Desktop 测试与静态门禁保持通过。打包改动还要在发布前针对 Debian 12 与 13 运行手动的 `Accept Debian package` 工作流。
- **发布。** 只有 [COMMUNITY-LINUX.md](COMMUNITY-LINUX.md#release-and-verification) 中的工作流可以发布安装包。不要手工上传产物或移动标签。

## 上游项目说明

DeepSeek Harness 仍处于早期阶段，并在积极开发中。上游项目不接受针对其自有代码树的外部拉取请求，本分叉也不会代为转交。

帮助生态还有很多其它方式：

- 插件或核心的缺陷请走上游项目自己的渠道。
- 创建令你感兴趣的插件并分享出来，为项目加上 `dsh-plugin` 话题，让其他人更容易找到。
- 撰写有关 DeepSeek Harness 的博客文章和操作指南。
- 回答问题并帮助其他社区成员。

DeepSeek Harness 的设计支持深度定制。我们并不认为官方仓库中的包天然就比社区开发的包更重要。你可以将上游仓库看作一种理念、一份官方示例以及一处灵感来源，而不是我们要求社区遵循的方向。

探索未至之境。
