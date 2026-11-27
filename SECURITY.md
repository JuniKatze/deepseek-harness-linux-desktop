# Security policy

English | [中文](#中文说明)

## Supported versions

Only the newest published release of the community Debian package (`dsh-desktop-linux`) receives security fixes. Older packages are not patched; upgrade to the newest release instead.

## Reporting a vulnerability

Do not open a public issue, discussion, or pull request for a vulnerability. Report it privately to the repository owner through GitHub.

Preferred channel: GitHub Private Vulnerability Reporting for this repository ("Security" tab → "Report a vulnerability"). This repository's owner must enable it in the repository settings; it is not enabled by this repository's files. Tracked in [Community support boundaries](COMMUNITY-LINUX.md#community-support-boundaries).

While private reporting is unavailable, use the repository owner's GitHub profile contact address, include "dsh-linux-desktop security" in the subject, and encrypt or withhold exploit details until a private channel is confirmed.

Include the affected package version (`dpkg-query -W -f='${Version}\n' dsh-desktop-linux`), the platform, the impact you believe is reachable, and the smallest reproduction you can share safely.

## What belongs here

- This fork's packaging, electron-builder configuration, `.desktop` entry, post-install scripts, and release workflow.
- The Electron shell under `apps/desktop/`: window, IPC admission, preloads, tray, titlebar, protocol handler, update policy.
- The Linux acceptance workflow and scripts under `scripts/` that gate this package.

Report defects in the upstream DeepSeek Harness plugin tree to [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness). This fork keeps that tree byte-identical and cannot fix it locally.

## What this repository's signatures do and do not prove

Published releases ship `SHA256SUMS.asc`, a clearsigned `release-notes.md.asc`, and the public key. Those signatures prove that the bytes were produced by the release workflow from the recorded commit; they are not a security audit, and the `.deb` payload itself is unsigned at the dpkg level. A compromised build job could still produce a malicious package that passes every mechanical check. Review the released commit and the workflow run before trusting a download.

The bundled third-party inventory is `THIRD_PARTY_NOTICES.md`, also installed as `/usr/share/doc/dsh-desktop-linux/THIRD_PARTY_NOTICES.md`. It lists direct dependencies, not the complete transitive closure; `pnpm-lock.yaml` records the pinned closure.

## Response expectations

The maintainers acknowledge reports on a best-effort basis and will tell you whether the report is in scope. There is no bug bounty and no SLA. Please allow a reasonable private window before publishing details.

## 中文说明

### 支持版本

只有最新发布的社区 Debian 安装包（`dsh-desktop-linux`）会获得安全修复。旧版本不再修补，请升级到最新发布版。

### 上报漏洞

不要为漏洞提交公开 Issue、Discussion 或拉取请求。请通过 GitHub 私下报告给仓库 owner。

首选渠道：本仓库的 GitHub 私密漏洞报告（"Security" 页 → "Report a vulnerability"）。该功能需要仓库 owner 在仓库设置中开启，仓库文件本身无法开启，记录在[社区支持边界](COMMUNITY-LINUX.md#社区支持边界)。

私密报告不可用期间，请使用仓库 owner 的 GitHub 主页联系方式，主题写明 "dsh-linux-desktop security"，并在确认私密渠道前隐去或以加密方式保存利用细节。

请附上受影响的包版本（`dpkg-query -W -f='${Version}\n' dsh-desktop-linux`）、平台、你认为可达的影响，以及你能安全分享的最小复现。

### 属于本仓库的范围

- 本分叉的打包、electron-builder 配置、`.desktop` 项、安装后脚本与发布工作流。
- `apps/desktop/` 下的 Electron 外壳：窗口、IPC 准入、preload、托盘、标题栏、协议处理器、更新策略。
- `scripts/` 下为本安装包把关的 Linux 验收工作流与脚本。

上游 DeepSeek Harness 插件树的缺陷请报告给 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。本分叉保持该树逐字节一致，无法在本地修复。

### 签名能证明什么、不能证明什么

发布的版本附带 `SHA256SUMS.asc`、clearsign 的 `release-notes.md.asc` 与公钥。这些签名证明"这些字节由该工作流从记录的提交构建并发布"，不是安全审计；`.deb` 载荷本身在 dpkg 层未签名。构建任务若被攻陷，仍可能产出通过全部机械校验的恶意包。信任下载之前，请复核被发布的提交与产生它的工作流运行。

随包的第三方清单是 `THIRD_PARTY_NOTICES.md`，同时以 `/usr/share/doc/dsh-desktop-linux/THIRD_PARTY_NOTICES.md` 安装。它列出直接依赖，而不是完整传递闭包；`pnpm-lock.yaml` 记录了固定的闭包。

### 响应预期

维护者尽力确认报告，并告知是否属于本仓库范围。没有漏洞赏金，也没有 SLA。公开细节前，请留出合理的私密处理窗口。
