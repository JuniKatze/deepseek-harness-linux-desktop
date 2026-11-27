# Agent Note: Debian 验收与支持边界

Status: implemented

[English](2026-11-27-debian-acceptance-boundaries.md) | 中文

## Problem

社区 Debian 安装包此前没有可重复的方式证明：发布的 `.deb` 能在 Debian 12 与 13 上安装、能覆盖升级上一版本、卸载不会删除用户数据，也能经受"窗口仍在运行被 `dpkg` 替换掉的文件"这种状态。安装包也没有携带 `/usr/share/doc/<包名>/copyright`，而仓库的贡献与支持文档指向本分叉并不存在的上游 GitHub Discussions。

## Decision

验收放在 `scripts/accept-debian.ts` 与 `.github/workflows/accept-debian.yml`。脚本在被检验的环境内运行：每一次 `dpkg -i`、`dpkg -r`、`dpkg -P` 与 fixture 进程都由容器承担；元数据、lintian 以及 Host/PTC/插件/Office 冒烟则针对解包到 `/tmp` 之外的载荷运行，因为 Linux 沙箱会用 tmpfs 挂载 `/tmp`，放在里面的内容对沙箱子进程不可见。脚本复用发布辅助脚本的控制字段、载荷与控制归档校验器，不再维护第二份。

旧进程用例自己从旧载荷启动一个 Host，安装新包，然后断言 fixture 仍在运行被替换的 inode、被替换的 `app.asar` inode 已消失，并断言检测能报告它。检测只读取 `/proc` 与安装树；脚本不会向任何非自己启动的进程发送信号，也不会重启应用。发现旧进程时，报告给出的唯一处置是用户完全退出。

缺失的 Debian 文档在构建内修复：`apps/desktop/scripts/debian-doc-files.mjs` 重写已完成的 `.deb`，写入带 MIT 全文的 DEP-5 `copyright` 与 `THIRD_PARTY_NOTICES.md`，再重建归档。否决 `DebOptions.license`，是因为 app-builder-lib 把它当作 EULA 文本传给 fpm，而 fpm 的 `--license` 只填控制字段，两者都不产生 `copyright` 文件。

支持、安全、Issue 模板与贡献文档属于分叉自有内容，按设计双语。仓库设置无法由文件改动——Issues、私密漏洞报告、分支保护、Dependabot 告警——在 `COMMUNITY-LINUX.md` 中记录为 owner 的手工步骤，这里不代为执行。

## Alternatives considered

**本期就加应用内安装身份守卫。** 否决原因是它会改动 `main.ts` 中的产品行为与可见对话框，而验收脚本无需触碰应用就能检测并报告同一状态。脚本中的检测规则正是该守卫日后需要的参照。

**升级后由验收脚本重启应用。** 否决原因是重启会正好掩盖该用例存在的意义：何时退出应由用户决定；结束或重启进程的脚本还有可能影响无关会话。

**把 lintian overrides 作为包内容发布。** 否决原因是 electron-builder 的 Debian 目标没有文档化的位置放置应用树之外的文件；把允许清单放在脚本旁，能让每个被抑制的标签都可评审，并对未解释的错误直接失败。

**用纯分叉文本替换 `CONTRIBUTING.md`。** 否决原因是上游说明仍解释了插件树为何不接受本地修复；现在分叉章节写明本仓库渠道，并保留上游文本作为背景。

## Consequences

每一个可机械检验的包承诺现在都有命令与工作流支撑，被跳过的升级阶段会明确声明而不是当作通过。安装包新增两个文档文件，代价是每次发布多一次归档重建：打包机需要 `dpkg-deb`，并需要约两倍载荷大小的临时磁盘。

应用仍然没有针对"安装已被替换"的内置守卫。在补上之前，`SUPPORT.md`、`COMMUNITY-LINUX.md`、Issue 模板与验收报告给出的处置一致：完全退出并重新启动。

## Testing

`scripts/accept-debian.spec.ts` 用注入命令与合成进程表覆盖控制字段、载荷、desktop 项、排序、描述符、旧进程、数据保留与 lintian 决策；`scripts/accept-debian-workflow.spec.ts` 固定触发器、权限、矩阵、容器隔离以及"没有结束进程的步骤"。`apps/desktop/tests/debian-doc-files.spec.ts` 覆盖 copyright 渲染与归档重写，`apps/desktop/tests/debian-doc-packaging.spec.ts` 覆盖 electron-builder 钩子。当前 `.deb` 的重建副本通过 `verify-package`，并从解包载荷启动安装后的 Host，完成真实 PTC、插件与 Office 冒烟。随后在 Debian 12 容器中第一次运行 `fresh-install` 就证明：安装后的应用缺少 `libgbm1` 便无法启动，而 runner 镜像恰好自带该库。安装包现在声明它，配置测试与发布元数据门禁都会要求它。在同一个容器里，落地后的 `stale-process` 用例让旧载荷的 Host 达到 ready，并在 `dpkg -i` 期间继续运行；它报告了被删除的 `app.asar`、快照、ICU 数据与可执行文件，并给出从协议 4 到协议 5 的差异与"完全退出"的处置。
