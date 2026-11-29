# DeepSeek Harness Linux Desktop (Community Build)

[中文说明](#中文说明)

## English

This repository is a community fork of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It adds an unofficial Electron desktop package for Debian Linux. It is not affiliated with, endorsed by, or published by DeepSeek. The current upstream base is the released `dsh-v0.2.3-alpha.2` tag; this branch follows released versions, not later commits on upstream `master`.

### Supported system

- Debian 12 or 13
- amd64 / x86_64
- Electron Desktop mode with the bundled DeepSeek Harness Desktop Host
- Bundled Node.js 26.13.1 primary runtime for workspace dependencies
- Debian `libatomic1` dependency required by the bundled Node.js 26.13.1 runtime

### Upstream plugin parity

The first-party plugin sources and composition remain exactly those of `dsh-v0.2.3-alpha.2`. The [fixed upstream check](scripts/verify-community-upstream.ts) protects the complete `packages/`, `vendor/`, `apps/cli/`, `apps/web/`, and `apps/desktop-host/` trees, including file bytes and Git modes. Linux-specific behavior belongs to Desktop; it must not modify plugin sources or rewrite first-party plugin files during packaging.

From the repository root, run `pnpm run verify-community-upstream`. The check compares both the index and the working tree with fixed release fingerprints, rejects added source files, and does not fetch a branch or require a local tag object. Ignored build outputs are not source-tree inputs. Advance these fingerprints only when explicitly following another released version.

The whitespace hook still runs the original Git check and fails on any diagnostic. Do not reformat upstream plugin files to satisfy local checks.

### Package identity

- Debian package: `dsh-desktop-linux`
- Command: `dsh-linux-desktop`
- Installation directory: `/opt/DSH Linux Desktop`
- Desktop entry: `dsh-linux-desktop.desktop`
- Application ID: `io.github.junikatze.dsh-linux-desktop`
- External protocol: `dsh-linux://open`
- Harness profile: `$DSH_HOME/profiles/linux-desktop`
- Electron user data: `$XDG_CONFIG_HOME/DSH Linux Desktop`

The package can coexist with other DeepSeek Harness desktop shells. It shares sessions, credentials, attachments, and storage under `$DSH_HOME`, but keeps executable dependencies, plugin activation, model overrides, caches, and desktop state separate.

### Install

Download the `.deb` and `SHA256SUMS` from GitHub Releases, verify the checksum, then install:

```sh
sha256sum -c SHA256SUMS --ignore-missing
sudo apt install ./dsh-desktop-linux-<version>-linux-amd64-unsigned.deb
```

The package is currently unsigned at the dpkg level. Releases published after the signing switch also ship `SHA256SUMS.asc` and `dsh-linux-desktop-signing-key.asc`; when those files are present, verify the signature as described in [Release and verification](#release-and-verification) before installing. Verify that it came from this repository's Releases page either way.

The sidebar uses the upstream DeepSeek Harness logo and wordmark. Closing the workspace window hides it to the system tray without stopping tasks; use the tray menu to reopen it or explicitly quit. Quitting warns before interrupting active tasks. This does not enable login autostart or a separate background service.

The Linux titlebar is a shell-owned document, separate from the unchanged Web workspace in its own WebContentsView; no DSH plugin changes are required. The dependency patch for the Office WASM fallback remains in place.

### Known limitations

- No in-app automatic updates or server-enforced updates; the update-channel setting is not shown.
- No GUI management of the `dsh` command.
- Office conversion uses the bundled WASM engine instead of a native LibreOffice engine.
- Only amd64 is currently packaged.
- Uninstalling with `dpkg -r` or `dpkg -P` removes the program only: sessions, storage, credentials, attachments, and desktop settings under `$DSH_HOME` and `$XDG_CONFIG_HOME/DSH Linux Desktop` are kept. There is no data purge option.

### Continuous integration

`.github/workflows/community-ci.yml` runs on every push to `community/linux-desktop`, on pull requests targeting it, and on manual dispatch. Five hosted `ubuntu-24.04` jobs cover the upstream boundary, static and documentation gates, the build, lint and duplication, and the Desktop tests; the `community checks passed` aggregate job is the single required check. The workflow pins Node.js 26.13.1 and uses the repository `pnpm` release from `packageManager`; it needs no self-hosted runner labels or repository secrets.

The upstream automatic lanes listed below are disabled because their jobs target runners and credentials this fork does not operate. Their `on:` blocks are reduced to `workflow_dispatch` in `ci.yml`, `ci-windows.yml`, `ci-python.yml`, `ci-master.yml`, `release.yml`, `release-vendor.yml`, `sandbox.yml`, `e2e.yml`, and `build-preview-cloudflare.yml`, and the trigger comments are updated to match; their jobs and steps remain the upstream definitions, so re-enabling a lane is a one-block change. `scripts/ci-workflow.spec.ts` pins the disabled event sets, and `scripts/community-ci-workflow.spec.ts` owns the community lane. After syncing upstream, reapply these trigger changes and re-run both specs; `verify-community-upstream` protects only the five upstream trees, not `.github/`.

### Release and verification

`.github/workflows/release-linux-desktop.yml` is the only release path for the Debian package. It is manual dispatch only: `version` must equal `apps/desktop/package.json`, `publish` defaults to `false`, and `confirm` must read `publish <version>` before anything is signed. The `build` job runs the complete `package:desktop:linux:x64` chain on a hosted `ubuntu-24.04` runner with Node.js 26.13.1, then [the release helper](scripts/release-linux-desktop.ts) validates the packaging evidence, the `.deb` control fields, the dependency alternatives for Debian 12 and 13, the packaged file list, and the runtime smoke stages, and writes `SHA256SUMS`, `build-record.json`, `release-notes.md`, and `THIRD_PARTY_NOTICES.md`. The `verify` job downloads that suite and re-checks it independently against the workflow commit. The reusable Debian 12/13 acceptance matrix consumes the same build artifact, and `publish` needs both it and the re-verification job. With `publish=false` the run stops there: no tag, no release, and no signature.

Publication requires a `desktop-release` Environment with required reviewers and a deployment branch rule for `community/linux-desktop`. Configure it before the first signed run: GitHub creates an unprotected Environment automatically when the job first references a name that does not exist, and any approval then applies only from that point. The `publish` job checks out no repository code and runs only GitHub-owned actions plus `sha256sum`, `gpg`, `git`, and `gh`, so repository scripts never execute where the signing key is available. Its only write permission is `contents: write`.

The signing material lives in three Environment secrets, never in the repository: `DESKTOP_GPG_PRIVATE_KEY` (ASCII-armored key, or base64 of the armored block), `DESKTOP_GPG_PASSPHRASE`, and `DESKTOP_GPG_FINGERPRINT` (40 hexadecimal characters). The job fails before producing any output when a secret is missing, when the imported key fingerprint differs, or when `gpg` cannot sign; it never writes a placeholder signature. The key exists only in GitHub Secrets and in `$RUNNER_TEMP/gnupg`, which an `always()` step removes.

The job also refuses to continue when a release or tag of that name already exists, creates the release as a draft at the workflow commit, uploads the assets, and only then makes the draft public. A failure before that last step leaves the release invisible as a draft; because the tag already exists at that point, delete the draft and the tag by hand before retrying the same version. The workflow never force-pushes, never moves a tag, and never overwrites an uploaded asset.

Each signed release publishes the armored public key as `dsh-linux-desktop-signing-key.asc`, a detached signature `SHA256SUMS.asc`, and a clearsigned `release-notes.md.asc`. The job appends the signing fingerprint to the release body before signing, so the body and both signatures name the same key. After the first signed release, record that fingerprint here; keep it identical to the release body and never commit key material.

Users verify a release with:

```sh
gpg --import dsh-linux-desktop-signing-key.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c SHA256SUMS
sudo apt install ./dsh-desktop-linux-<version>-linux-amd64-unsigned.deb
```

The signature binds the published bytes to the workflow and commit that produced them; it is not a code audit, and the `.deb` payload itself remains unsigned at the dpkg level. A compromised build job could still produce a malicious package that passes these mechanical checks, so review the released commit and the run that produced it.

### Debian acceptance

`.github/workflows/accept-debian.yml` is a manual gate with no automatic trigger; it can also be called by another workflow. It takes one `.deb` from a URL or from a calling run's artifact and checks the control fields and a single Debian archive member set, the payload layout, the nine icon sizes, the desktop entry, tray image, Debian `copyright`, `THIRD_PARTY_NOTICES.md`, the `~` ordering, and lintian against [the checked-in allowlist](scripts/accept-debian.lintian.json). It then extracts the payload outside `/tmp` — the Linux sandbox mounts a tmpfs over `/tmp`, so a payload there is invisible to PTC subprocesses — and boots the installed Host for real PTC evaluation, CLI plugin installation and removal, and Office conversion. Two disposable containers, `debian:12` and `debian:13` on amd64, then install inside the container and run [the acceptance suite](scripts/accept-debian.ts): fresh install, overwrite upgrade over the supplied previous release, uninstall with data-retention assertions, and the stale-process regression. The previous release `.deb` arrives as `old-deb-url` with its `old-deb-sha256`, or as the `old-deb-artifact-name` artifact of a calling run; `release-linux-desktop.yml` forwards the dispatch inputs `old_deb_url` and `old_deb_sha256`, so a `publish=false` run can cover the upgrade and stale-process stages against a published release.

The same script runs from a terminal: `verify-package`, `extract`, `smoke-installed`, `fresh-install`, `upgrade`, `stale-process`, `uninstall`, and `suite`. The install subcommands need root because `dpkg` changes system state; `smoke-installed` needs a prepared repository (`pnpm install`), because it reuses the packaged-runtime smoke.

Not covered, and not claimed as passing: real tray icon rendering, titlebar drag, double-click maximize, fullscreen transitions, window focus and compositor interaction. Verify those by hand with the checklist below, on a real display.

Manual GUI checklist, unverified by this repository's automation:

- Launch from the application menu; the window opens with the Linux titlebar and the workspace beside it.
- Drag the titlebar, double-click it to maximize, and toggle fullscreen; the controls match the window state.
- Switch to another workspace and back; the window keeps its state and the tray entry stays.
- Close the workspace window; the tray icon stays and reopens the same window without stopping tasks.
- Quit from the tray while a task runs; the confirmation appears and declining keeps the task running.

The `linux-desktop-v*` tag trigger stays disabled. Enable it only after `desktop-release` has required reviewers, and keep the rule that the tag must point at the commit being released; the same overwrite checks then apply. Manual dispatch is the supported path until that change has been reviewed.

### Version ordering and upgrades

electron-builder writes the semver prerelease separator as Debian `~`: `0.2.3-alpha.2` becomes `0.2.3~alpha.2`. Debian ordering then reads `0.2.3~alpha.2 < 0.2.3`, `0.2.3~alpha.2 < 0.2.3~alpha.10`, `0.2.3~alpha.10 < 0.2.3~rc.1`, and `0.2.2~rc.3 < 0.2.3~alpha.1`. Numeric runs compare numerically, so `alpha.10` sorts after `alpha.2`; a hyphen would make the suffix a Debian revision instead, putting `0.2.3-alpha.2` above `0.2.3`, which is why the acceptance script rejects a hyphenated `Version` and `dpkg --compare-versions` asserts each pair.

`dpkg` replaces files but never ends a running application. A window left open during the install keeps executing the replaced binary and the replaced `app.asar`; its Host protocol can then disagree with the runtime the package now contains, and code execution fails with errors that name neither the installation nor the version. The shell has no in-app guard for this state yet, so the acceptance script is the detector: it reads `/proc` without writing to it, reports the stale process and the restart it needs, and fails instead of passing. It never signals a process it did not start, and it never restarts the application to make the state disappear. Quitting is the user's action: tray menu → Quit, then relaunch.

Rehearse locally without any secret and without uploading:

```sh
pnpm exec tsx scripts/release-linux-desktop.ts prepare --version <version> --commit <sha> --out /tmp/dsh-release
pnpm exec tsx scripts/release-linux-desktop.ts verify-suite --version <version> --commit <sha> --dir /tmp/dsh-release
sha256sum -c /tmp/dsh-release/SHA256SUMS
```

The helper reads the newest complete `apps/desktop/.desktop-build/packaging-runs/<id>` record; pass `--run <dir>` to verify an older run, and `--min-bytes`/`--max-bytes` only for fixture-sized packages. Run it through `gh workflow run release-linux-desktop.yml -f version=<version> -f publish=false` for a hosted dry run. This fork does not provide an apt repository, dpkg-level package signatures, or in-app automatic updates.

### Upstream release sync

`.github/workflows/upstream-sync.yml` runs daily at 03:17 UTC and on manual dispatch. It reads the upstream tag list without a token, keeps only `dsh-v<semver>` tags, selects the highest by semver, and never follows upstream `master` or a commit. With no newer tag the read-only `detect` job ends the run: no branch, no pull request, no issue, no failure.

With a newer tag the `prepare` job merges that tag on a long-lived `sync/upstream-<tag>` branch, rewrites the pinned release and the five tree fingerprints in `scripts/verify-community-upstream.ts` and its pinned spec, updates the four version mentions in this file, and opens or updates one pull request against `community/linux-desktop`. It also asserts that the fork survived the merge: the Community CI triggers, the disabled upstream triggers, the Linux Desktop entry points, and the Node.js 26.13.1 primary runtime pin. The job never merges, never pushes `community/linux-desktop`, and never creates a tag; merging the pull request stays a human decision.

Run it by hand with `gh workflow run upstream-sync.yml -f tag=dsh-vX` (omit `tag` to follow the newest release, add `-f dry_run=true` to prepare and discard). The local equivalent is:

```sh
git fetch --filter=blob:none --no-tags https://github.com/deepseek-ai/deepseek-harness.git +refs/tags/dsh-vX:refs/tags/dsh-vX
pnpm exec tsx scripts/sync-community-upstream.ts apply --tag dsh-vX
pnpm run verify-community-upstream
```

A merge conflict, a `patchedDependencies` version drift, a lockfile change outside `pnpm-lock.yaml`, or any change to the five protected trees stops the job with exit code 20, 21, or 22 and lists the affected paths plus the commands to resolve them in the run summary. Resolve conflicts on the sync branch by hand and run `apply --tag dsh-vX` again; the script rewrites the pinned baseline on top of your merge commit and leaves that commit intact.

A pull request created with `secrets.GITHUB_TOKEN` does not trigger other workflows, so the job dispatches `Community CI` onto the sync branch explicitly. Confirm that `community checks passed` is attached to the pull request head before merging. Repository Issues are disabled, so a failure is visible only in the failed run and its summary.

### Community support boundaries

- Accepted change surface: `apps/desktop/**`, `.github/**`, `scripts/**`, `apps/desktop/tests/**`, and root documentation including this file. The five upstream trees stay byte-identical, and plugin or core fixes belong upstream.
- Support channel: [SUPPORT.md](SUPPORT.md) plus the Linux issue templates. Security reports follow [SECURITY.md](SECURITY.md) and never a public issue.
- [CODEOWNERS](.github/CODEOWNERS) lists only fork-owned paths, so upstream review rules keep their own meaning and this fork does not claim ownership of upstream code.
- Repository settings a maintainer must enable by hand, because files in this repository cannot: Issues (without it the templates cannot be filed), Private Vulnerability Reporting (preferred by `SECURITY.md`), branch protection for `community/linux-desktop` requiring the `community checks passed` check, and Dependabot alerts. Discussions stay disabled on purpose; support goes through issues. Pinning third-party Actions to full commit SHAs is recommended but not enforced by any workflow here.

### Build

From the repository root:

```sh
pnpm install
pnpm run package:desktop:linux:x64
```

The verified `.deb` is written under `apps/desktop/.desktop-build/targets/linux-x64/unsigned-artifacts/`.

## 中文说明

本仓库是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的社区分叉，增加非官方 Debian Linux Electron 桌面安装包。它不是 DeepSeek 官方发行，也不代表 DeepSeek 的认可或支持。当前上游基线是已发布的 `dsh-v0.2.3-alpha.2` 标签；本分支只跟随发布版本，不同步上游 `master` 上的后续提交。

### 支持范围

- Debian 12 或 13
- amd64 / x86_64
- Electron Desktop 模式，并保留随包的 DeepSeek Harness Desktop Host
- 用于工作区依赖的内置 Node.js 26.13.1 主运行时
- 内置 Node.js 26.13.1 主运行时所需的 Debian `libatomic1` 依赖

### 上游插件一致性

第一方插件源码和组合严格保持为 `dsh-v0.2.3-alpha.2`。[固定上游检查](scripts/verify-community-upstream.ts)保护完整的 `packages/`、`vendor/`、`apps/cli/`、`apps/web/` 和 `apps/desktop-host/` 树，包括文件字节与 Git 模式。Linux 专属行为属于 Desktop，不得修改插件源码，也不得在打包时重写第一方插件文件。

在仓库根运行 `pnpm run verify-community-upstream`。检查同时将 index 和工作树与固定发布指纹比较，拒绝新增源码文件，不拉取分支，也不要求本地存在 tag 对象。被忽略的构建产物不属于源码树输入。只有明确跟进另一个发布版本时，才能更新这些指纹。

空白检查 hook 仍执行原始 Git 检查，任何空白诊断都会失败。不要为通过本地检查而重新格式化上游插件文件。

### 包身份

- Debian 包名：`dsh-desktop-linux`
- 命令：`dsh-linux-desktop`
- 安装目录：`/opt/DSH Linux Desktop`
- 桌面项：`dsh-linux-desktop.desktop`
- 应用 ID：`io.github.junikatze.dsh-linux-desktop`
- 外部协议：`dsh-linux://open`
- Harness profile：`$DSH_HOME/profiles/linux-desktop`
- Electron 用户数据：`$XDG_CONFIG_HOME/DSH Linux Desktop`

本包可以和其他 DeepSeek Harness 桌面壳并行安装。它们共享 `$DSH_HOME` 下的会话、凭证、附件和 storage，但可执行依赖、插件激活、模型覆盖、缓存及桌面状态彼此独立。

### 安装

从 GitHub Releases 下载 `.deb` 和 `SHA256SUMS`，校验后安装：

```sh
sha256sum -c SHA256SUMS --ignore-missing
sudo apt install ./dsh-desktop-linux-<版本>-linux-amd64-unsigned.deb
```

当前安装包在 dpkg 层未签名。启用签名后发布的版本还会附带 `SHA256SUMS.asc` 与 `dsh-linux-desktop-signing-key.asc`；存在这些文件时，必须先按[发布与校验](#发布与校验)校验签名再安装。无论哪种情况，都要确认文件来自本仓库的 Releases 页面。

侧栏使用上游 DeepSeek Harness 的 logo 和字标。关闭工作区窗口会隐藏到系统托盘，不会停止任务；通过托盘菜单可以重新打开或明确退出，退出前会提示正在运行的任务将被中断。这不启用登录自启动，也不安装独立后台服务。

Linux 标题栏是壳自有的文档，与独立 WebContentsView 中原样的 Web 工作区分离，不修改 DSH 插件。Office WASM 回退所需的依赖补丁仍然保留。

### 已知限制

- 不提供应用内自动更新或服务端强制更新，也不显示更新渠道设置。
- 不在 GUI 中管理 `dsh` 命令。
- Office 转换使用随包的 WASM 引擎，不提供 Linux 原生 LibreOffice 引擎。
- 当前只打包 amd64。
- 用 `dpkg -r` 或 `dpkg -P` 卸载只移除程序：`$DSH_HOME` 与 `$XDG_CONFIG_HOME/DSH Linux Desktop` 下的会话、storage、凭证、附件和桌面设置都会保留，也不提供清除数据的选项。

### 持续集成

`.github/workflows/community-ci.yml` 在每次推送到 `community/linux-desktop`、以其为目标的拉取请求以及手动触发时运行。五个托管 `ubuntu-24.04` 任务分别覆盖上游边界、静态与文档门禁、构建、lint 与重复代码检查，以及 Desktop 测试；`community checks passed` 聚合任务就是唯一必需的检查。工作流固定 Node.js 26.13.1，并使用 `packageManager` 指定的仓库 pnpm 版本，不依赖自建 runner 标签或仓库密钥。

下列上游自动流水线已关闭，因为它们的任务依赖本分叉不运营的 runner 和凭证。在 `ci.yml`、`ci-windows.yml`、`ci-python.yml`、`ci-master.yml`、`release.yml`、`release-vendor.yml`、`sandbox.yml`、`e2e.yml` 和 `build-preview-cloudflare.yml` 中把 `on:` 块缩减为 `workflow_dispatch`，并同步更新触发器说明；其 jobs 与 steps 仍保持上游定义，重新启用某条流水线只需改回一个块。`scripts/ci-workflow.spec.ts` 固定已关闭的事件集合，`scripts/community-ci-workflow.spec.ts` 负责社区流水线。同步上游后必须重新应用这些触发器改动并重跑两个 spec；`verify-community-upstream` 只保护五棵上游树，不保护 `.github/`。

### 发布与校验

`.github/workflows/release-linux-desktop.yml` 是 Debian 安装包唯一的发布路径。它只能手动触发：`version` 必须等于 `apps/desktop/package.json`，`publish` 默认为 `false`，并且在任何签名动作之前 `confirm` 必须写成 `publish <version>`。`build` 任务在托管的 `ubuntu-24.04`、Node.js 26.13.1 上跑完整的 `package:desktop:linux:x64` 链，然后由[发布辅助脚本](scripts/release-linux-desktop.ts)校验打包证据、`.deb` 控制字段、Debian 12/13 两种依赖命名、安装文件清单以及运行时冒烟 stage，最后写出 `SHA256SUMS`、`build-record.json`、`release-notes.md` 和 `THIRD_PARTY_NOTICES.md`。`verify` 任务下载该套件，并针对工作流提交独立复核。可复用的 Debian 12/13 验收矩阵使用同一份 build artifact，`publish` 需要该矩阵与独立复核都通过。`publish=false` 时流程到此为止：不打标签、不建 release、不产生签名。

发布依赖名为 `desktop-release` 的 Environment，并为其配置必需审批者和 `community/linux-desktop` 部署分支限制。必须在首次签名运行前配置好：如果任务引用了一个不存在的名称，GitHub 会自动创建一个无保护的 Environment，之后补配的审批只对新运行生效。`publish` 任务不 checkout 任何仓库代码，只运行 GitHub 自有 action 以及 `sha256sum`、`gpg`、`git`、`gh`，因此仓库脚本不会在密钥可用的步骤里执行。它唯一的写权限是 `contents: write`。

签名材料只放在三个 Environment secret 中，绝不进入仓库：`DESKTOP_GPG_PRIVATE_KEY`（ASCII-armored 私钥，或其 armored 文本的 base64）、`DESKTOP_GPG_PASSPHRASE` 和 `DESKTOP_GPG_FINGERPRINT`（40 位十六进制）。缺少任一 secret、导入密钥的指纹不符或 `gpg` 无法签名时，任务会在产生任何签名文件之前失败，绝不写入占位签名。私钥只存在于 GitHub Secrets 与 `$RUNNER_TEMP/gnupg`，后者由 `always()` 步骤删除。

同名 release 或 tag 已存在时，任务拒绝继续；否则它以工作流提交为 target 创建 **draft** release，上传资产，最后才把 draft 转正。最后一步之前失败只会留下对外不可见的 draft；由于此时 tag 已存在，重试同一版本前必须人工删除该 draft 和 tag。工作流不使用 force-push，不移动 tag，也不覆盖已上传资产。

每次签名发布都会附带公钥 `dsh-linux-desktop-signing-key.asc`、detached 签名 `SHA256SUMS.asc`，以及 clearsign 的 `release-notes.md.asc`。任务在签名前把签名指纹追加到 release 正文，因此正文与两个签名指向同一把密钥。首次签名发布之后，把该指纹记录在本节；它必须与 release 正文一致，且任何情况下都不要提交密钥材料。

用户校验步骤：

```sh
gpg --import dsh-linux-desktop-signing-key.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c SHA256SUMS
sudo apt install ./dsh-desktop-linux-<版本>-linux-amd64-unsigned.deb
```

签名证明的是"这些字节由该工作流从该提交构建并发布"，不是代码审计；`.deb` 载荷本身在 dpkg 层仍未签名。构建任务若被攻陷，仍可能产出通过机械校验的恶意包，因此要复核被发布的提交和产生它的运行。

### Debian 验收

`.github/workflows/accept-debian.yml` 是手动门禁，没有自动触发器，也可被其它工作流调用。它从 URL 或调用方运行的 artifact 取得一个 `.deb`，检查控制字段与控制归档成员、载荷布局、九组图标尺寸、desktop 项、托盘图、Debian `copyright`、`THIRD_PARTY_NOTICES.md`、`~` 版本排序，并按[随仓库的允许清单](scripts/accept-debian.lintian.json)运行 lintian。随后它把载荷解包到 `/tmp` 之外（Linux 沙箱会给 `/tmp` 挂 tmpfs，放在那里的载荷对 PTC 子进程不可见），启动安装后的 Host 做真实 PTC 求值、CLI 插件安装与移除、Office 转换。两个一次性容器 `debian:12` 与 `debian:13`（amd64）随后在容器内安装，并运行[验收套件](scripts/accept-debian.ts)：全新安装、用给定上一版本覆盖升级、带数据保留断言的卸载，以及旧进程回归。上一版 `.deb` 通过 `old-deb-url` 与其 `old-deb-sha256` 提供，或用调用方运行的 `old-deb-artifact-name` artifact；`release-linux-desktop.yml` 转发 dispatch 输入 `old_deb_url` 与 `old_deb_sha256`，因此 `publish=false` 的运行也能对已发布版本覆盖升级与旧进程阶段。

同一脚本可在终端直接使用：`verify-package`、`extract`、`smoke-installed`、`fresh-install`、`upgrade`、`stale-process`、`uninstall`、`suite`。安装类子命令需要 root，因为 `dpkg` 会改动系统状态；`smoke-installed` 需要已准备好的仓库（`pnpm install`），因为它复用打包运行时冒烟。

以下内容不在覆盖范围，也不会被声称通过：真实托盘图标渲染、标题栏拖拽、双击最大化、全屏切换、窗口焦点与合成器交互。请在真实显示环境按下面的清单人工验收。

人工 GUI 清单（本仓库自动化未验证）：

- 从应用菜单启动；窗口带 Linux 标题栏打开，旁边是工作区。
- 拖拽标题栏、双击最大化、切换全屏；控件与窗口状态一致。
- 切到其它工作区再回来；窗口保持状态，托盘项仍在。
- 关闭工作区窗口；托盘图标仍在，可重新打开同一窗口而不中断任务。
- 任务运行时从托盘退出；出现确认提示，取消后任务继续运行。

`linux-desktop-v*` tag 触发保持关闭。只有在 `desktop-release` 配好必需审批者、并保留"tag 必须指向本次提交"的规则之后才能启用；届时防覆盖检查同样生效。在该改动通过评审之前，手动触发是唯一受支持的方式。

### 版本排序与升级

electron-builder 把 semver 的预发布分隔符写成 Debian 的 `~`：`0.2.3-alpha.2` 变成 `0.2.3~alpha.2`。Debian 的排序因此是 `0.2.3~alpha.2 < 0.2.3`、`0.2.3~alpha.2 < 0.2.3~alpha.10`、`0.2.3~alpha.10 < 0.2.3~rc.1`、`0.2.2~rc.3 < 0.2.3~alpha.1`。数字段按数值比较，所以 `alpha.10` 排在 `alpha.2` 之后；若写成连字符，后缀会变成 Debian revision，`0.2.3-alpha.2` 反而高于 `0.2.3`——这正是验收脚本拒绝带连字符的 `Version`，并用 `dpkg --compare-versions` 逐对断言的原因。

`dpkg` 只替换文件，从不结束正在运行的应用。安装时仍打开的窗口会继续执行被替换的二进制与被替换的 `app.asar`；它的 Host 协议可能与安装包现在包含的运行时不一致，随后代码执行失败，报错既不提安装也不提版本。外壳目前没有针对该状态的内置守卫，因此由验收脚本承担检测：只读 `/proc`，报告旧进程及其需要的重启，并以失败而不是通过结束检查。它不会向任何非自己启动的进程发送信号，也不会用自动重启掩盖该状态。退出是用户自己的动作：托盘菜单 → 退出，然后重新启动。

无需任何 secret、也不上传的本地演练：

```sh
pnpm exec tsx scripts/release-linux-desktop.ts prepare --version <版本> --commit <sha> --out /tmp/dsh-release
pnpm exec tsx scripts/release-linux-desktop.ts verify-suite --version <版本> --commit <sha> --dir /tmp/dsh-release
sha256sum -c /tmp/dsh-release/SHA256SUMS
```

辅助脚本默认读取最新的完整 `apps/desktop/.desktop-build/packaging-runs/<id>` 记录；用 `--run <dir>` 复核旧的运行，只有夹具尺寸的包才需要 `--min-bytes`/`--max-bytes`。托管干跑使用 `gh workflow run release-linux-desktop.yml -f version=<版本> -f publish=false`。本分叉不提供 apt 仓库、dpkg 层包签名或应用内自动更新。

### 上游发布同步

`.github/workflows/upstream-sync.yml` 每天 UTC 03:17 和手动触发时运行。它不需要 token 就能读取上游标签列表，只保留 `dsh-v<semver>` 形式的发布标签，按语义化版本选出最新者，绝不跟随上游 `master` 或某个提交。没有更新的标签时，只读的 `detect` 任务直接结束：不建分支、不建 PR、不开 Issue、不产生失败。

有更新的标签时，`prepare` 任务在长期同步分支 `sync/upstream-<tag>` 上合并该标签，改写 `scripts/verify-community-upstream.ts` 及其固定断言 spec 中的发布版本与五棵树指纹，更新本文件中的四处版本号，并对 `community/linux-desktop` 建立或更新唯一一个 PR。它同时断言分叉的关键不变量在合并后仍在：Community CI 触发器、被关闭的上游触发器、Linux Desktop 入口，以及 Node.js 26.13.1 主运行时锁定。任务不合并、不推送 `community/linux-desktop`、不打标签；合并 PR 始终是人的决定。

手动运行：`gh workflow run upstream-sync.yml -f tag=dsh-vX`（省略 `tag` 跟随最新发布，加 `-f dry_run=true` 只准备后丢弃）。本地等价命令：

```sh
git fetch --filter=blob:none --no-tags https://github.com/deepseek-ai/deepseek-harness.git +refs/tags/dsh-vX:refs/tags/dsh-vX
pnpm exec tsx scripts/sync-community-upstream.ts apply --tag dsh-vX
pnpm run verify-community-upstream
```

合并冲突、`patchedDependencies` 版本漂移、`pnpm-lock.yaml` 之外的 lockfile 改动，或五棵受保护树的任何偏移，都会让任务以退出码 20、21 或 22 停止，并在运行摘要中列出受影响路径和处理命令。冲突需要在同步分支上人工解决，然后再次运行 `apply --tag dsh-vX`；脚本会在你的合并提交之上改写固定基线，不改写该提交。

用 `secrets.GITHUB_TOKEN` 创建的 PR 不会触发其它工作流，因此任务会显式把 `Community CI` 派发到同步分支。合并前确认 `community checks passed` 已挂到 PR 的 head 上。仓库已关闭 Issues，失败只在失败的运行及其摘要中可见。

### 社区支持边界

- 接受的改动范围：`apps/desktop/**`、`.github/**`、`scripts/**`、`apps/desktop/tests/**`，以及包括本文件在内的根目录文档。五棵上游树保持逐字节一致，插件与核心修复属于上游。
- 支持入口：[SUPPORT.md](SUPPORT.md) 与 Linux Issue 模板。安全问题遵循 [SECURITY.md](SECURITY.md)，绝不使用公开 Issue。
- [CODEOWNERS](.github/CODEOWNERS) 只列分叉自有路径，因此上游评审规则保持原意，本分叉不声称拥有上游代码。
- 需要维护者手工开启的仓库设置（仓库文件无法开启）：Issues（不开启则模板无法提交）、私密漏洞报告（`SECURITY.md` 首选）、为 `community/linux-desktop` 配置要求 `community checks passed` 的分支保护，以及 Dependabot 告警。Discussions 有意保持关闭，支持走 Issue。建议把第三方 Action 固定到完整提交 SHA，但本仓库的工作流尚未强制。

### 构建

在仓库根目录执行：

```sh
pnpm install
pnpm run package:desktop:linux:x64
```

验证后的 `.deb` 位于 `apps/desktop/.desktop-build/targets/linux-x64/unsigned-artifacts/`。
