# Support

English | [中文](#中文说明)

This document describes what support this community fork provides for the unofficial Debian Linux desktop package, what it does not cover, and what to include when asking for help. It is not an official DeepSeek support channel, and nothing here is a service-level commitment.

## What this repository supports

- Debian 12 (bookworm) or Debian 13 (trixie) on amd64 / x86_64.
- The `.deb` published on this repository's Releases page and installed with `sudo apt install ./dsh-desktop-linux-<version>-linux-amd64-unsigned.deb`.
- Electron Desktop mode: the shell, its bundled DeepSeek Harness runtime, the bundled Office conversion engine, and external plugin installation through the app or the `dsh` command.
- Installation, overwrite upgrade, and uninstall behavior, including the guarantee that uninstalling never deletes `$DSH_HOME` sessions, storage, credentials, or attachments.

## What it does not support

- Other distributions, architectures other than amd64, containers, WSL, and remote desktops this fork has not measured.
- An apt repository, in-app automatic updates, or server-enforced updates. The package genuinely has none; see [Known limitations](COMMUNITY-LINUX.md#known-limitations).
- Third-party plugins themselves. Report their defects to their authors; this fork supports only plugin installation, activation, and removal.
- Upstream DeepSeek Harness plugin behavior. The plugin tree is byte-identical to the pinned upstream release, and fixes belong upstream.
- Windows and macOS packages. This fork publishes Linux only.

## After an upgrade, fully quit and relaunch

`dpkg` replaces files but never ends a running application. If DSH Linux Desktop is still running when a newer `.deb` is installed, that window keeps executing the old code while the new files sit on disk. The Host protocol of the running shell and the replaced runtime can then disagree, and code execution fails with errors that mention neither the installation nor the version.

If the app misbehaves right after an upgrade, quit it completely (tray menu → Quit, then confirm no window or background process remains), start it again, and retry before reporting anything. Acceptance reports and the acceptance script also refuse to treat a stale process as a pass; nothing in this repository ends a process you started.

## Before asking for help

Collect these facts; the Linux bug template asks for the same ones:

- Package version: `dpkg-query -W -f='${Version}\n' dsh-desktop-linux`
- Package metadata: `dpkg-deb -f <the downloaded .deb> Package Version Architecture Depends`
- How it was installed: fresh install, or an upgrade over which version
- Whether the app was fully quit before that upgrade
- The exact error text, from the app window, the terminal that started it, or `journalctl --user -n 200 --no-pager`
- Whether external plugins are installed, and which ones
- For a suspected stale process, `ls -l /proc/<pid>/exe` for the running window

## Where to ask

Use the Linux issue templates in this repository ([bug](.github/ISSUE_TEMPLATE/linux-bug.yml), [feature request](.github/ISSUE_TEMPLATE/linux-feature.yml)). They are the community support channel for this fork.

Repository Issues are currently closed on the fork's default branch settings; while they are closed, the templates cannot be filed and the only channels are the repository owner's GitHub profile and the Releases page. Enabling Issues is a repository-owner setting and is tracked in [Community support boundaries](COMMUNITY-LINUX.md#community-support-boundaries); this document and the templates are ready for that change and do not enable it by themselves.

Do not report security problems in a public issue; follow [SECURITY.md](SECURITY.md).

## Response expectations

- Best effort, by the fork's maintainers, in their own time. There is no SLA, no on-call rotation, and no guarantee of a fix.
- Clear reproductions on Debian 12 or 13 amd64 get priority over reports without environment facts.
- A report may be closed as out of scope when it falls under "what it does not support".

## 中文说明

本文说明本社区分叉为非官方 Debian Linux 桌面安装包提供什么支持、不覆盖什么，以及求助时需要提供哪些信息。它不是 DeepSeek 官方支持渠道，也不构成任何服务等级承诺。

### 支持范围

- Debian 12（bookworm）或 Debian 13（trixie），amd64 / x86_64。
- 本仓库 Releases 页面发布、并通过 `sudo apt install ./dsh-desktop-linux-<版本>-linux-amd64-unsigned.deb` 安装的 `.deb`。
- Electron Desktop 模式：外壳、随包 DeepSeek Harness 运行时、随包 Office 转换引擎，以及通过应用或 `dsh` 命令安装的外部插件。
- 安装、覆盖升级与卸载行为，包括"卸载不会删除 `$DSH_HOME` 中的会话、storage、凭证与附件"这一保证。

### 不支持范围

- 其它发行版、amd64 之外的架构、容器、WSL，以及本分叉未实测的远程桌面环境。
- apt 仓库、应用内自动更新或服务端强制更新；安装包确实不提供这些能力，见[已知限制](COMMUNITY-LINUX.md#中文说明)。
- 第三方插件本身。插件缺陷请报告给其作者；本分叉只支持插件的安装、激活与移除。
- 上游 DeepSeek Harness 插件行为。插件树与固定上游发布版逐字节一致，修复属于上游。
- Windows 与 macOS 安装包。本分叉只发布 Linux。

### 升级后必须完全退出并重启

`dpkg` 只替换文件，不会结束正在运行的应用。安装新 `.deb` 时如果 DSH Linux Desktop 仍在运行，那个窗口会继续执行旧代码，而磁盘上已经是新文件。运行中外壳的 Host 协议与已被替换的运行时可能不一致，随后代码执行失败，报错既不提安装也不提版本。

如果升级后立刻出现异常，请先完全退出应用（托盘菜单 → 退出，并确认没有残留窗口或后台进程），重新启动并重试，再提交问题。验收报告与验收脚本同样不会把"旧进程仍在运行"当作通过；本仓库不会结束你自己启动的进程。

### 求助前请收集

- 包版本：`dpkg-query -W -f='${Version}\n' dsh-desktop-linux`
- 包元数据：`dpkg-deb -f <下载的 .deb> Package Version Architecture Depends`
- 安装方式：全新安装，还是从哪个版本覆盖升级
- 该次升级前是否完全退出了应用
- 完整报错文本：应用窗口、启动它的终端，或 `journalctl --user -n 200 --no-pager`
- 是否安装了外部插件，分别是哪些
- 怀疑旧进程时，运行中窗口的 `ls -l /proc/<pid>/exe`

### 提问渠道

使用本仓库的 Linux Issue 模板（[缺陷](.github/ISSUE_TEMPLATE/linux-bug.yml)、[功能请求](.github/ISSUE_TEMPLATE/linux-feature.yml)）。它们就是本分叉的社区支持入口。

仓库默认分支当前关闭了 Issues；关闭期间模板无法提交，唯一渠道是仓库 owner 的 GitHub 主页与 Releases 页面。开启 Issues 属于仓库 owner 的设置，记录在[社区支持边界](COMMUNITY-LINUX.md#社区支持边界)；本文与模板已为该变更准备好，但本身不会开启它。

安全问题不要发公开 Issue，请遵循 [SECURITY.md](SECURITY.md)。

### 响应预期

- 维护者尽力而为，没有 SLA、没有 on-call，也不保证修复。
- 在 Debian 12 或 13 amd64 上能清晰复现、并附环境事实的报告优先。
- 属于"不支持范围"的报告可能被直接关闭。
