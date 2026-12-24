# Changelog

## [1.5.1](https://github.com/dkomeza/dockolin/compare/v1.5.0...v1.5.1) (2026-12-24)


### Fixes

* closing a pull request can't delete a main build's image ([#29](https://github.com/dkomeza/dockolin/issues/29)) ([47fbb50](https://github.com/dkomeza/dockolin/commit/47fbb508ce32926fcb050f5f1a0c7d0da6c268ac))

## [1.5.0](https://github.com/dkomeza/dockolin/compare/v1.4.0...v1.5.0) (2026-12-18)


### Features

* the images and secrets workflows run on the caller's own runners ([#27](https://github.com/dkomeza/dockolin/issues/27)) ([39c8e4f](https://github.com/dkomeza/dockolin/commit/39c8e4f2812b75367770e9ed499022a028f5b9cf))

## [1.4.0](https://github.com/dkomeza/dockolin/compare/v1.3.0...v1.4.0) (2026-12-10)


### Features

* a lifecycle phase's command takes secrets in its env ([#25](https://github.com/dkomeza/dockolin/issues/25)) ([5c81d8e](https://github.com/dkomeza/dockolin/commit/5c81d8e3106f6843d876c7a27709ba125dd0d070))

## [1.3.0](https://github.com/dkomeza/dockolin/compare/v1.2.0...v1.3.0) (2026-12-05)


### Features

* docs an operator can run dockolin from, and the agent repo as a setting ([#22](https://github.com/dkomeza/dockolin/issues/22)) ([25d224f](https://github.com/dkomeza/dockolin/commit/25d224f7ac0d0a741164268d73b105cfe2cf3f0e))
* the agent reads private GHCR packages with an optional GHCR token ([#24](https://github.com/dkomeza/dockolin/issues/24)) ([38179d1](https://github.com/dkomeza/dockolin/commit/38179d1cd981795bbbc7981fd05b6797356161ff))

## [1.2.0](https://github.com/dkomeza/dockolin/compare/v1.1.0...v1.2.0) (2026-12-05)


### Features

* route.health gives each resource a Pangolin health check ([#19](https://github.com/dkomeza/dockolin/issues/19)) ([30a624c](https://github.com/dkomeza/dockolin/commit/30a624c76cba9c2d405b4627cccece0b4b6522a5))
* the agent keeps its resources' targets in line with route ([#21](https://github.com/dkomeza/dockolin/issues/21)) ([94c975b](https://github.com/dkomeza/dockolin/commit/94c975b4b3e86a6c10139ea44c7cfebfd3b23be7))

## [1.1.0](https://github.com/dkomeza/dockolin/compare/v1.0.0...v1.1.0) (2026-12-05)


### Features

* bootstrap sets up the agent only; app secrets come from GitHub (BAN-122) ([#18](https://github.com/dkomeza/dockolin/issues/18)) ([d3bfd7d](https://github.com/dkomeza/dockolin/commit/d3bfd7da26257d5455ea54be924731dc3a5258a3))
* lifecycle phases in the deploy config (BAN-116) ([#12](https://github.com/dkomeza/dockolin/issues/12)) ([a788fd8](https://github.com/dkomeza/dockolin/commit/a788fd844932853706d9c312d31fb60ef48075e3))
* the agent makes each app's Pangolin sites and Newts (BAN-121) ([#15](https://github.com/dkomeza/dockolin/issues/15)) ([94e0652](https://github.com/dkomeza/dockolin/commit/94e0652c04b1fcc86107a8474ff61157b5ca99c8))
* the agent picks each app's subnets (BAN-120) ([#14](https://github.com/dkomeza/dockolin/issues/14)) ([2ef7cad](https://github.com/dkomeza/dockolin/commit/2ef7cade5d47acbe861828532f4374f54d0628ad))
* the App installation is the list of apps (BAN-119) ([#17](https://github.com/dkomeza/dockolin/issues/17)) ([f8e34ac](https://github.com/dkomeza/dockolin/commit/f8e34ac6a3ce97405af557cdfddc6f1e3de6fd18))

## 1.0.0 (2026-12-04)


### Features

* a reusable workflow builds every app's images (BAN-110) ([#4](https://github.com/dkomeza/dockolin/issues/4)) ([83422bc](https://github.com/dkomeza/dockolin/commit/83422bcc0b73937e268c018b70ade27447cc6f8e))
* authenticate the agent as a GitHub App (BAN-108) ([#2](https://github.com/dkomeza/dockolin/issues/2)) ([5ce188f](https://github.com/dkomeza/dockolin/commit/5ce188f7d5a40a30bd6bbc12795f439c26970f07))
* keep each app's containers apart (BAN-113) ([#8](https://github.com/dkomeza/dockolin/issues/8)) ([8dc2ac6](https://github.com/dkomeza/dockolin/commit/8dc2ac68d099bbf6cd8bf0b8fa6b14734521b216))
* read each app's deploy config from its main (BAN-109) ([#3](https://github.com/dkomeza/dockolin/issues/3)) ([a538611](https://github.com/dkomeza/dockolin/commit/a538611afebe1542417c17423aeb45f0e3fef895))
* snapshot strategies for SQLite and Postgres (BAN-112) ([#7](https://github.com/dkomeza/dockolin/issues/7)) ([19aae4a](https://github.com/dkomeza/dockolin/commit/19aae4a960230de413f9373e85987af7fb5ed7a3))
* the agent updates itself from the agent repo's main (BAN-111) ([#5](https://github.com/dkomeza/dockolin/issues/5)) ([8d5f855](https://github.com/dkomeza/dockolin/commit/8d5f855af2819488f10d8c9aafc0931a4fe10b94))
