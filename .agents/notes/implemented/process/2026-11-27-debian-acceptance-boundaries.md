# Agent Note: Debian acceptance and support boundaries

Status: implemented

English | [中文](2026-11-27-debian-acceptance-boundaries.zh.md)

## Problem

The community Debian package had no repeatable way to prove that a published `.deb` installs on Debian 12 and 13, upgrades over the previous release, uninstalls without deleting user data, or survives the state where a window keeps running the files `dpkg` replaced. The package also shipped no `/usr/share/doc/<package>/copyright`, and the repository's contribution and support documents pointed at upstream GitHub Discussions, which this fork does not have.

## Decision

Acceptance lives in `scripts/accept-debian.ts` plus `.github/workflows/accept-debian.yml`. The script runs inside the environment under test: containers own every `dpkg -i`, `dpkg -r`, `dpkg -P`, and the fixture process, while metadata, lintian, and the Host/PTC/plugin/Office smoke run against a payload extracted outside `/tmp`, because the Linux sandbox mounts a tmpfs over `/tmp` and hides anything stored there. The script reuses the release helper's control, contents, and control-archive validators instead of duplicating them.

The stale-process case starts its own Host from the old payload, installs the new package, and asserts that the fixture still runs the replaced inode, that the replaced `app.asar` inode is gone, and that detection reports it. Detection reads `/proc` and the install tree only; the script never signals a process it did not start and never restarts the application. When a stale process is found, the only remedy the report offers is a full quit by the user.

The missing Debian documentation is fixed inside the build: `apps/desktop/scripts/debian-doc-files.mjs` rewrites the finished `.deb` with a DEP-5 `copyright` carrying the MIT text and `THIRD_PARTY_NOTICES.md`, then rebuilds the archive. `DebOptions.license` was rejected because app-builder-lib passes it to fpm as EULA text, and fpm's `--license` only fills the control field; neither produces a `copyright` file.

Support, security, issue template, and contribution documents are fork-owned and bilingual by construction. Repository settings that files cannot change — Issues, private vulnerability reporting, branch protection, Dependabot alerts — are documented as owner actions in `COMMUNITY-LINUX.md` rather than performed here.

## Alternatives considered

**Add an in-app install-identity guard now.** This lost for this phase because it changes product behavior and user-visible dialogs in `main.ts`, while the acceptance script can detect and report the same state without touching the application. The detection rules in the script are the reference the guard would need later.

**Let the acceptance script restart the application after an upgrade.** This lost because a restart would hide exactly the failure the case exists to expose: the user must decide when to quit, and a script that ends or restarts the process would also risk ending unrelated sessions.

**Ship lintian overrides as package content.** This lost because electron-builder's Debian target has no documented slot for files outside the application tree; a documented allowlist beside the script keeps every suppressed tag reviewable and fails on unexplained errors.

**Replace `CONTRIBUTING.md` with fork-only text.** This lost because the upstream notice still explains why the plugin tree takes no local fixes; the fork section now names this repository's channels and keeps the upstream text as context.

## Consequences

Every package claim that can be checked mechanically now has a command and a workflow behind it, and the skipped upgrade stage announces itself instead of passing. The package gains two documentation files at the cost of one archive rebuild per release, which requires `dpkg-deb` on the packaging host and roughly twice the payload size in temporary disk.

The application still has no in-app guard against a replaced installation. Until that changes, `SUPPORT.md`, `COMMUNITY-LINUX.md`, the issue templates, and the acceptance report all state the same remedy: fully quit and relaunch.

## Testing

`scripts/accept-debian.spec.ts` covers control, payload, desktop-entry, ordering, descriptor, stale-process, data-retention, and lintian decisions with injected commands and a synthetic process table; `scripts/accept-debian-workflow.spec.ts` pins the triggers, permissions, matrix, container isolation, and the absence of process-ending steps. `apps/desktop/tests/debian-doc-files.spec.ts` covers the copyright rendering and the archive rewrite, and `apps/desktop/tests/debian-doc-packaging.spec.ts` covers the electron-builder hook. A rebuilt copy of the current `.deb` passes `verify-package` and boots the installed Host for real PTC, plugin, and Office smoke from its extracted payload. The first Debian 12 container run of `fresh-install` then proved the installed application cannot start without `libgbm1`, a library the runner image happens to provide; the package now declares it and both the configuration test and the release metadata gate require it. In that same container the deployed `stale-process` case reached Host readiness from the old payload, kept it running through `dpkg -i`, reported the deleted `app.asar`, snapshot, ICU data, and executable, and stated the protocol change from 4 to 5 with the full-quit remedy.
