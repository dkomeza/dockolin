# Developing dockolin

This page is for working on dockolin itself: the agent, `bootstrap` and the
shared workflows. To run dockolin, see
[Setting up the server](server-setup.md); to onboard an app, see
[Adding an app](adding-an-app.md).

Everything in this repo is the agent. A server's agent rebuilds itself from
its agent repo's `main`, the repo `DOCKOLIN_REPO` names (your fork, such as
`you/dockolin`: see [The agent's settings](server-setup.md#the-agents-settings)),
whenever `main` moves to another commit, whatever the commit changed
(`agent/self-update.ts`). So a merge to your fork's `main` runs on your
server, as root, within a loop: see [Self-update](github-app.md#self-update).
Develop on branches, and merge to `main` only what you want running.

## Repo layout

The agent is Bun running TypeScript source, with no build step. Its only
runtime dependency is `age-encryption`.

### The agent, `agent/`

| File                                                          | What it does                                                                                                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `main.ts`                                                     | The loop: self-update, list the installation, upkeep, teardown, plan and act, every 30 s. See [The loop](how-it-works.md#the-loop).                                                                    |
| `config.ts`                                                   | What the agent reads from the server: `agent.env` and the secret files under `/run/secrets`.                                                                                                           |
| `installed.ts`, `teardown.ts`                                 | Which repos are apps (the GitHub App's installation, with a deploy config on `main`), and removing an app that left it, after 24 hours.                                                                |
| `app-config.ts`, `app.ts`, `load.ts`                          | Parsing and checking an app's deploy config, and reading its templates and secrets lock from `main` at the commit the config was read at.                                                              |
| `template.ts`                                                 | Rendering an app's Compose templates with `docker compose config`, refusing ones that break the hardening rules, and setting what only the agent sets (images by digest, labels, limits, data volume). |
| `naming.ts`                                                   | Every name an app's Previews and installations go by, in Docker, GHCR, Pangolin and GitHub, built and parsed in one place.                                                                             |
| `planner.ts`, `slug-planner.ts`, `long-lived-planner.ts`      | The three pools' decisions (PR Previews, Slug Previews, long-lived installations). Pure functions: the adapters observe, the planners decide.                                                          |
| `act.ts`                                                      | Runs the plans' actions in order, one at a time; a failed action is logged and the next loop retries.                                                                                                  |
| `deploy.ts`                                                   | One Preview deploy, start to finish, with the app's lifecycle phases.                                                                                                                                  |
| `long-lived-deploy.ts`, `long-lived-docker.ts`, `snapshot.ts` | One long-lived deploy with its Snapshot and rollback; the Docker side of installations; the Snapshot script, which the agent runs in a one-off container of its own image.                             |
| `sites.ts`, `newts.ts`, `subnets.ts`                          | Each app's two Pangolin sites, its two networks and Newts (the `<app>-newts` project), and the subnets the agent picks for them.                                                                       |
| `long-lived-resources.ts`, `routed-targets.ts`                | Making each installation's Pangolin resource, and keeping every owned resource's target in line with the config's `route`.                                                                             |
| `secrets-lock.ts`                                             | The secrets lock's format, and decrypting an app's secrets in memory. The secrets workflow's encrypt step uses the same file.                                                                          |
| `github-app.ts`, `github.ts`                                  | Authenticating as the GitHub App (JWT, per-repo installation tokens), and the GitHub API calls for one app repo.                                                                                       |
| `pangolin.ts`, `ghcr.ts`, `registry-auth.ts`, `docker.ts`     | The Pangolin Integration API, GHCR reads with the optional GHCR token, and `docker compose` for Previews.                                                                                              |
| `clone.ts`, `self-update.ts`, `helper.ts`                     | The agent's clone of the agent repo's `main` in the `dockolin-src` volume, the decision to update, and the helper container that rebuilds and replaces the agent.                                      |
| `run.ts`, `parse.ts`                                          | Running a command with a timeout and a minimal environment; small hand-written JSON readers that stand in for a schema library.                                                                        |
| `Dockerfile`                                                  | The agent's image: Bun, git, and the static docker CLI with its Compose and Buildx plugins. Built on the server, never pulled.                                                                         |
| `test-app.ts`, `test-secrets.ts`                              | Test fixtures only: banki's app from `docs/examples/banki/`, and a fixed age key and ciphertext. Left out of the image by `.dockerignore`.                                                             |

Each module's header comment says what it owns and why; read it before
changing the module.

### The rest

| File or directory               | What it does                                                                                                                                                                                                     |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.compose.yaml`            | The `dockolin` Compose project: the `agent` service, its hardening, secrets, the Docker socket and the `dockolin-src` volume.                                                                                    |
| `bootstrap`                     | The bash script an operator runs on the server to write the agent's settings (`agent.env`) and secrets to the secrets directory and make the age key. Re-runnable. See [Bootstrap](server-setup.md#5-bootstrap). |
| `age-keygen.ts`                 | Makes the server's age key pair with `node:crypto` only. `bootstrap` runs it in the pinned Bun image, with no network.                                                                                           |
| `secrets-workflow.ts`           | The encrypt step of the secrets workflow, run on GitHub's runner from dockolin's checkout.                                                                                                                       |
| `.github/workflows/images.yml`  | The shared images workflow apps call. See [docs/images-workflow.md](images-workflow.md).                                                                                                                         |
| `.github/workflows/secrets.yml` | The shared secrets workflow apps call. See [docs/secrets-workflow.md](secrets-workflow.md).                                                                                                                      |
| `.github/workflows/ci.yml`      | This repo's checks and tests.                                                                                                                                                                                    |
| `.github/workflows/release.yml` | release-please. See [Releases](#releases).                                                                                                                                                                       |
| `workflow-harness.ts`           | Test helper: runs a workflow's steps under bash against a fake `gh` and a fake `docker` that answer from fixtures and record every call.                                                                         |
| `*.test.ts` at the root         | Tests of `bootstrap`, `age-keygen.ts`, `agent.compose.yaml`, the shared workflows, the release config and the worked example.                                                                                    |
| `docs/examples/banki/`          | The worked example: a real app's deploy config, templates and caller workflows. Tests read these files, so change them only with the tests.                                                                      |

## Checks

You need:

- **Bun**, at the version in `packageManager` in `package.json`
  (`bun@1.4.3`).
- **Node**, at the version in `.node-version` (`24`). `tsc`, `oxlint` and
  `oxfmt` run on Node, so the checks need it besides Bun.
- **Docker** with Compose v2, for the tests that render or run Compose. See
  [Tests](#tests). Without it those tests are skipped.
- **git**, for one test of `agent/clone.ts`, and **shellcheck**, for the test
  that lints `bootstrap`. Both are optional: without them, that test is
  skipped.

Then, from a clone of the repo:

```sh
bun install --frozen-lockfile
bun run typecheck      # tsc -b
bun run lint           # oxlint --type-aware --deny-warnings
bun run format:check   # oxfmt --check
bun run test           # bun test
```

`bun run format` rewrites files in place. oxfmt formats Markdown too, so run
it after editing the docs. It ignores `bun.lock` and `CHANGELOG.md`.
`bunfig.toml` sets exact installs, so `bun add` pins the version it adds.

CI (`.github/workflows/ci.yml`) runs on every pull request and every push to
`main`. It has two jobs on `ubuntu-latest`, each with a 10-minute timeout and
Bun and Node set up from the same files:

| Job     | Runs                                                                                     |
| ------- | ---------------------------------------------------------------------------------------- |
| `check` | `bun install --frozen-lockfile`, then `typecheck`, `lint` and `format:check`             |
| `test`  | `bun install --frozen-lockfile`, then `bun run test`, with the runner's Docker available |

A new push to a pull request cancels its running CI; runs on `main` are never
cancelled.

## Tests

- **Most tests need nothing but Bun.** The planners are pure, and the
  adapters are tested against fakes.
- **Docker CLI only.** `compose.test.ts`, `example.test.ts` and
  `agent/template.test.ts` run `docker compose config` to render
  `agent.compose.yaml` and the templates the way Compose reads them. They
  start nothing. They are skipped when there is no `docker` on `PATH`.
- **A running Docker daemon.** `agent/isolation.test.ts`,
  `agent/postgres-snapshot.test.ts`, `agent/teardown-docker.test.ts` and
  `agent/command-env-docker.test.ts` start
  real containers and networks (pinned Alpine, Postgres 17 and Bun images,
  pulled on the first run). They are skipped when `docker info` fails.
- **A Linux daemon, for one check.** `agent/isolation.test.ts` first tests
  whether the daemon keeps a container off an internal network it isn't on,
  as Docker's own firewall rules do on Linux. On a daemon that routes between
  its networks (OrbStack, for one), the test that an app's installation can't
  reach another app's Previews is skipped, and only the Preview side is
  tested. CI's `ubuntu-latest` runs both.
- **bootstrap.** `bootstrap.test.ts` runs the real script with a fake
  `docker`, apart from one test that makes a key with the real one in the
  pinned Bun image. It is skipped without a `docker` CLI, and needs a running
  daemon when there is one.
- **The workflows.** `images-workflow.test.ts` and `secrets-workflow.test.ts`
  run the shared workflows' steps through `workflow-harness.ts`, as if called
  from `dkomeza/banki`, with fake `gh` and `docker`.
- **Fixtures are banki's.** The worked example in `docs/examples/banki/` is
  what `agent/test-app.ts`, `example.test.ts` and the workflow tests load.
  The images test checks that the example images caller's services match the
  example `deploy.yaml`. Changing an example file means changing the tests.

## Releases

dockolin is versioned with
[release-please](https://github.com/googleapis/release-please), configured by
`release-please-config.json` and `.release-please-manifest.json`. The whole
repo is one version, tagged `vX.Y.Z`. On every push to `main`,
`.github/workflows/release.yml` keeps one Release PR open, with the next
version and its notes, from the
[Conventional Commits](https://www.conventionalcommits.org/) titles since the
last Release. Merging the Release PR tags `vX.Y.Z` and creates the GitHub
Release, with its notes added to [CHANGELOG.md](../CHANGELOG.md). The Release
PR changes `package.json`, `CHANGELOG.md` and the manifest only.

dockolin is at 1.x, so:

| Commit title                               | Next version   |
| ------------------------------------------ | -------------- |
| `fix: …`                                   | patch, `1.1.1` |
| `feat: …`                                  | minor, `1.2.0` |
| `feat!: …`, or a `BREAKING CHANGE:` footer | major, `2.0.0` |

Only `feat` and `fix` commits appear in the notes; the other types
(`chore`, `docs`, `refactor`, `test`, `ci` and so on) are hidden. When pull
requests are squash-merged, the title is the commit's title, so write it as
the Release notes line.

What the repo needs for this to work, in a fork too:

- **Settings, Actions, General: "Allow GitHub Actions to create and approve
  pull requests"** must be on. The Release PR is opened with `GITHUB_TOKEN`.
- **The Release PR runs no workflows**, because GitHub doesn't run workflows
  on a pull request opened with `GITHUB_TOKEN`. If a ruleset on `main`
  requires CI's checks, they never report on it, so whoever merges it needs
  the ruleset's bypass. CI runs on `main` right after the merge.
- Merging the Release PR is a commit on `main`, so servers following that
  `main` update themselves to it, as with any other merge.

Apps pin a Release's commit of the shared workflows, not a branch: see
[Pinning a Release](images-workflow.md#pinning-a-release). Anything that
changes the workflows' inputs, outputs or behaviour is part of what an app
pins, so give it a `feat` or `fix` title, and `!` when callers must change.

## Bumping pinned images

Every image dockolin runs or builds from is pinned by tag and digest. To find
the digest of a new tag, for example:

```sh
docker buildx imagetools inspect oven/bun:1.4.4-slim
```

and take the `Digest:` line. Bump each in one pull request, with the checks
passing.

| Image                              | Where it is pinned                                                                                                                                                      | Notes                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bun, `oven/bun:<version>-slim`     | `agent/Dockerfile` (the `FROM` line), `bootstrap` (`bun_image`), `agent/postgres-snapshot.test.ts` (`BUN_IMAGE`), and `packageManager` in `package.json` (version only) | `bootstrap.test.ts` fails unless `bootstrap`'s image is the Dockerfile's. Nothing checks the others: change them together. `packageManager` sets the Bun of CI and of the secrets workflow, which reads it from dockolin's `package.json`. Update `@types/bun` in `devDependencies` to match. |
| docker CLI, `docker:<version>-cli` | `agent/Dockerfile` (the first `FROM`)                                                                                                                                   | Only the static `docker` binary and its Compose and Buildx plugins are copied from it. The self-update helper builds the agent with them.                                                                                                                                                     |
| Newt, `fosrl/newt:<version>`       | `NEWT_IMAGE` in `agent/newts.ts`                                                                                                                                        | `agent/newts.test.ts` checks the shape, `fosrl/newt:<version>@sha256:<64 hex>`. Each app's Newts run this image.                                                                                                                                                                              |
| Node                               | `.node-version`                                                                                                                                                         | Used by CI for `tsc`, `oxlint` and `oxfmt` only; the agent doesn't run on Node.                                                                                                                                                                                                               |

The GitHub Actions in the workflows are pinned by commit SHA, with the version
in a comment. Bump both together.
