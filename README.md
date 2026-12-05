<img src="docs/logo.svg" alt="" width="96" align="right">

# dockolin

The pull agent that deploys apps' Previews and long-lived installations onto
the home server. GitHub-hosted CI builds each app's images and pushes them to
GHCR. The agent, on the server, polls GitHub, runs the images from the app's
hardened Compose templates, routes them through Pangolin, and reports back
through GitHub Deployments. GitHub never reaches the server, and the server
never builds an app's code.

It was moved out of [dkomeza/banki](https://github.com/dkomeza/banki), where it
lived in `deploy/preview/`, with its git history. It deploys nothing yet: banki
still runs its own copy until the cut-over (BAN-115).

## Why a repo of its own

- **The Docker socket stays out of app repos that others can write to.** The
  agent runs as root against the host's Docker, and it updates itself from its
  repo's `main`, so whoever can merge to that `main` decides what runs as root
  on the server. Here, only dkomeza can. An app repo, such as Pop, where four
  developers and a supervisor have Write, holds only its deploy config. The
  agent reads that from the app's `main`, never from a pull request's branch,
  and refuses anything in it that would reach outside the app's own containers.
- **One copy of the deploy code.** The planners, the deploys and health checks,
  the Snapshots and rollbacks, the Pangolin and GitHub code and the self-update
  exist once, for every app. A fix reaches every app at once, and no app
  carries a copy that drifts.
- **A GitHub App instead of a PAT.** The agent gets a token for each repo from
  a private GitHub App. The token covers that one repo, carries only the App's
  few permissions, and expires after an hour. The App's key lives only on the
  server. See [docs/github-app.md](docs/github-app.md).

## What an app repo fills in

| In the app's repo                   | What it is                                                                                                   | See                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `.dockolin/deploy.yaml`             | The deploy config: the app's domain, services, route, health check, Preview pools and installations          | [The config](docs/deploy-config.md#the-config)                                                                |
| `.dockolin/preview.compose.yaml`    | The Preview template: one Preview, as plain Compose, hardened                                                | [Templates](docs/deploy-config.md#templates), [their rules](docs/deploy-config.md#the-rules-a-template-keeps) |
| `.dockolin/long-lived.compose.yaml` | The long-lived template: one installation, such as Edge or Production, with its data volume                  | [Templates](docs/deploy-config.md#templates)                                                                  |
| A workflow that calls `images.yml`  | Builds the app's images on GitHub's runners, pushes them to GHCR and cleans them up                          | [docs/images-workflow.md](docs/images-workflow.md)                                                            |
| A workflow that calls `secrets.yml` | Encrypts the GitHub Actions secrets the config names to the server's key, into `.dockolin/secrets.lock.yaml` | [docs/secrets-workflow.md](docs/secrets-workflow.md)                                                          |
| Workflows for its other Deployments | A Slug Preview's and a long-lived installation's Deployments. The agent makes PR Previews' itself            | [`previews`](docs/deploy-config.md#previews), [`longLived`](docs/deploy-config.md#longlived)                  |

Within the deploy config:

- **The health check** runs a command inside one of the app's services after
  each deploy, and can check that the app reports the deployed commit:
  [The health check](docs/deploy-config.md#the-health-check).
- **Lifecycle phases** run the app's own commands at fixed points of a
  deploy: `beforeStart` before every start, such as migrations, `firstBoot`
  on a fresh database, and `afterHealthy` once it is healthy. Secrets, the
  app's own GitHub Actions secrets, go in on stdin only:
  [Lifecycle phases](docs/deploy-config.md#lifecycle-phases).
- **The snapshot strategy**, `sqlite` or `postgres`, saves an installation's
  data before each deploy, and restores it if the deploy fails:
  [Snapshots](docs/deploy-config.md#snapshots).

banki's config is the worked example, in [docs/examples/banki](docs/examples/banki).

## On the server

Which apps the agent deploys is the GitHub App's installation, which only
dkomeza can change: an app is a repo it is installed on, with a deploy config
on its `main`. To add one, merge its config, install the GitHub App on its
repo and add its domain to Pangolin: the agent makes its Pangolin sites and
Newts itself, with no restart. Its secrets stay GitHub Actions secrets of its
repo, which its secrets workflow encrypts to the server's key. `bootstrap`
sets up the agent alone, and names no app. Removing the repo from the
installation tears the app down a day later, keeping its data. See
[docs/adding-an-app.md](docs/adding-an-app.md).

## Docs

- [docs/adding-an-app.md](docs/adding-an-app.md): setting up the server, and
  adding an app to it, or removing one.
- [docs/deploy-config.md](docs/deploy-config.md): the deploy config, the
  templates and their rules, lifecycle phases, the health check, Snapshots, and how apps
  are kept apart.
- [docs/images-workflow.md](docs/images-workflow.md): the shared images
  workflow, its inputs, and pinning a Release.
- [docs/secrets-workflow.md](docs/secrets-workflow.md): the shared secrets
  workflow, the secrets lock, and rotating a secret or the server's key.
- [docs/github-app.md](docs/github-app.md): the GitHub App, its key, and how
  the agent updates itself.
- [docs/decisions.md](docs/decisions.md): the ADRs behind the agent, which
  stay in banki, and what changed since.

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
