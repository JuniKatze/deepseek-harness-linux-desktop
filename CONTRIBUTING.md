# Contributing

English | [中文](CONTRIBUTING.zh.md)

## Contributing to this fork

This repository is a community fork of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that publishes an unofficial Debian Linux desktop package. It is not the upstream project, and it is not affiliated with, endorsed by, or supported by DeepSeek. The upstream project's GitHub Discussions do not exist on this fork and are not a support channel here.

- **Questions and defects.** Read [SUPPORT.md](SUPPORT.md) first, then use the Linux issue templates. Report security problems privately as described in [SECURITY.md](SECURITY.md); never in a public issue.
- **Pull requests.** This fork reviews changes to fork-owned paths only: `apps/desktop/`, `.github/`, `scripts/`, and documentation such as `COMMUNITY-LINUX.md`. The five upstream trees (`packages/`, `vendor/`, `apps/cli/`, `apps/web/`, `apps/desktop-host/`) stay byte-identical to the pinned release, so plugin and core fixes belong upstream. The boundaries are recorded in [Community support boundaries](COMMUNITY-LINUX.md#community-support-boundaries).
- **Checks.** A change must keep `pnpm run verify-community-upstream`, the Desktop tests, and the static gates green. Packaging changes also run the manual `Accept Debian package` workflow on Debian 12 and 13 before a release.
- **Releases.** Only the workflow in [COMMUNITY-LINUX.md](COMMUNITY-LINUX.md#release-and-verification) publishes a package. Do not upload artifacts or move tags by hand.

## Upstream project notice

DeepSeek Harness is still at an early stage and under active development. The upstream project does not accept external pull requests for its own trees, and this fork does not forward them.

There are many other ways to help the ecosystem:

- Report upstream plugin or core defects in the upstream project's own channels.
- Create a plugin that excites you and share it, tagging the project with the `dsh-plugin` topic so others can find it.
- Write blog posts and how-to guides about DeepSeek Harness.
- Answer questions and help other members of the community.

DeepSeek Harness is designed to be deeply customizable. We do not believe that packages in the official repository are inherently more important than packages created by the community. You may consider the upstream repository an idea, an official showcase, and a source of inspiration, but not a mandate from us.

Into the unknown.
