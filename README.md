<img src="docs/logo.svg" alt="" width="96" align="right">

# dockolin

The pull agent that deploys apps' Previews and long-lived environments onto the
home server. It was moved out of [dkomeza/banki](https://github.com/dkomeza/banki),
where it lived in `deploy/preview/`, with its git history, so that one agent can
deploy more than one app.

It deploys nothing yet: banki still runs its own copy until the cut-over.

It deploys the apps in the server's list of apps, each by the deploy config on
that app's `main`: see [docs/deploy-config.md](docs/deploy-config.md), with
banki's config as the worked example. It calls GitHub as a GitHub App: see
[docs/github-app.md](docs/github-app.md) for registering it and giving its key
to the server, and for how it updates itself from this repo's `main`. Every
app's images are built by one reusable workflow here: see
[docs/images-workflow.md](docs/images-workflow.md) for calling it. The rest of
its docs come later (BAN-114).

## Releases

dockolin is versioned with release-please: every push to `main` keeps a
Release PR open, and merging it tags `vX.Y.Z` and creates the GitHub Release.
Apps pin a Release's commit: see
[docs/images-workflow.md](docs/images-workflow.md#pinning-a-release).

## Checks

```sh
bun install
bun run typecheck
bun run lint
bun run format:check
bun run test
```
