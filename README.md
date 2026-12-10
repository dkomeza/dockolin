<img src="docs/logo.svg" alt="" width="96" align="right">

# dockolin

dockolin is a pull agent that runs on your own server and deploys your apps
there: each app's PR Previews, its Slug Previews and its long-lived
installations, such as Edge and Production. GitHub-hosted CI builds each
app's images and pushes them to GHCR. The agent polls GitHub, runs those
prebuilt images from the app's hardened Compose templates, routes them
through Pangolin, and reports back through GitHub Deployments. GitHub never
reaches the server, and the server never builds an app's code.

## How it works

```text
 app repo (you/shop)                         your server
 ┌──────────────────────────┐                ┌───────────────────────────────┐
 │ .dockolin/deploy.yaml    │   polls every  │ dockolin agent                │
 │ CI: images.yml ──► GHCR ─┼───────────────►│  ├─ docker compose: Previews, │
 │ Deployments (Slug, Edge, │   30 s, over   │  │  Edge, Production          │
 │   Production, PRs)  ◄────┼── HTTPS, out ──┤  └─ each app's Newts          │
 └──────────────────────────┘                └───────────────┬───────────────┘
                                                             │ outbound tunnel
                                    users ──► Pangolin VPS ◄─┘
```

- **An app is a repo your GitHub App is installed on**, with a
  `.dockolin/deploy.yaml` on its `main`. The agent reads the config, the
  templates and the secrets lock from `main` only, never from a pull
  request's branch.
- **CI builds, the server runs.** The shared
  [images workflow](docs/images-workflow.md) builds each app's images on
  GitHub's runners and pushes them to GHCR. The agent pulls them by tag or
  digest.
- **GitHub Deployments are the interface.** The agent creates a PR Preview's
  Deployment itself. The app's own workflows create the Deployments for Slug
  Previews and long-lived installations. The agent reports every deploy's
  progress as Deployment statuses.
- **One loop, every 30 seconds.** Each loop the agent checks for a new
  agent version, lists the apps, keeps each app's Pangolin sites, Newts,
  networks and resources in place, and runs at most one deploy.
- **Pangolin does the routing.** The agent makes each app's Pangolin sites
  and Newts, and a resource for each Preview and installation. You add the
  app's domain to Pangolin once.
- **Long-lived installations are kept safe.** Before each deploy onto
  existing data the agent takes a Snapshot of it (`sqlite` or `postgres`).
  If the deploy fails, it restores the Snapshot and the previous images.
- **The agent keeps no state of its own.** Docker labels, Pangolin and
  GitHub Deployments are its records, so it can be restarted at any time.
- **It updates itself** from the `main` of the agent repo you name: your
  fork of dockolin.

The whole picture, with the loop step by step, is in
[How dockolin works](docs/how-it-works.md).

## What you need

- A Linux server, x86_64, with rootful Docker and Compose v2. PR Previews'
  images are built for `linux/amd64` only. See
  [Setting up the server](docs/server-setup.md#what-you-need).
- A [Pangolin](https://github.com/fosrl/pangolin) on a VPS, with its
  Integration API turned on and an org API key: see
  [Pangolin](docs/server-setup.md#3-pangolin).
- A domain whose DNS you control, pointed at the Pangolin VPS.
- A GitHub account, your own fork of dockolin, and a private GitHub App
  registered on that account: see
  [Registering the App](docs/github-app.md#registering-the-app).
- For each app: a repo whose branch is named `main`, a containerized app,
  and its images as packages on GHCR, public, or private with a GHCR token. See
  [Adding an app](docs/adding-an-app.md#before-you-start).

## Getting started

In this README and the docs, your GitHub account is `you`, your fork is
`you/dockolin`, and the app is `you/shop`, served at `shop.example.com`.

1. **Fork dockolin** to `you/dockolin`. The agent updates itself from the
   fork's `main`, so whoever can merge to it decides what runs as root on
   your server. See [Fork dockolin](docs/server-setup.md#1-fork-dockolin).
2. **Prepare the server and Pangolin**: Docker's address pools, the
   Pangolin Integration API and its key. See
   [Setting up the server](docs/server-setup.md).
3. **Register the GitHub App** on your account and install it on
   `you/dockolin`. See [The agent's GitHub App](docs/github-app.md).
4. **Bootstrap and start the agent.** On the server, clone the fork, run
   `./bootstrap`, then start the agent:

   ```sh
   git clone https://github.com/you/dockolin.git
   cd dockolin
   ./bootstrap
   docker compose -f agent.compose.yaml up -d --build
   ```

   `bootstrap` asks for the App, Pangolin, the Newts' endpoint and the agent
   repo, `you/dockolin`. To check it worked, read the logs
   (`docker compose -f agent.compose.yaml logs -f agent`). On start the
   agent logs:

   ```text
   Updates itself from you/dockolin's main, which the GitHub App must be installed on
   This server's age recipient, which each app's secrets workflow encrypts to: age1…
   ```

   See [Bootstrap](docs/server-setup.md#5-bootstrap) and
   [Start the agent](docs/server-setup.md#6-start-the-agent).

5. **Add an app**: write `you/shop`'s deploy config and templates, call the
   images workflow, install the GitHub App on `you/shop` and add
   `shop.example.com` to Pangolin. The agent picks the app up on its next
   loop, with no restart. See [Adding an app](docs/adding-an-app.md).

## Docs

For operators, who run the server:

- [How dockolin works](docs/how-it-works.md): the concepts, the loop, what
  the agent keeps where, the security model and the fixed limits.
- [Setting up the server](docs/server-setup.md): the host, Pangolin,
  `bootstrap`, the secrets directory, the agent's settings, updating and
  removing the agent.
- [The agent's GitHub App](docs/github-app.md): registering it, its
  permissions, its key, and self-update.
- [Running dockolin day to day](docs/operations.md): logs, inspecting what
  runs, troubleshooting, restoring a Snapshot by hand, cleaning up.

For app authors, who onboard an app:

- [Adding an app](docs/adding-an-app.md): from an empty repo to a first PR
  Preview, and removing or renaming an app.
- [The deploy config](docs/deploy-config.md): every field of
  `.dockolin/deploy.yaml`, the templates and their rules, lifecycle phases,
  the route, the health check and Snapshots.
- [Deployments](docs/deployments.md): the Deployments an app's workflows
  create, their payloads, and the statuses the agent sets.
- [The images workflow](docs/images-workflow.md): the shared workflow that
  builds and cleans up an app's images.
- [The secrets workflow](docs/secrets-workflow.md): encrypting an app's
  GitHub Actions secrets to the server's key, and the secrets lock.
- [docs/examples/banki](docs/examples/banki): a real app's deploy config,
  templates and workflow callers, as a worked example.

For contributors:

- [Developing dockolin](docs/development.md): the repo layout, checks,
  tests and releases.
- [Decisions](docs/decisions.md): the history and the decisions behind the
  agent.

## Security model

The short version. The full one is in
[How dockolin works](docs/how-it-works.md#security-model).

- **The agent runs as root with the host's Docker socket.** Treat it as
  root on the server.
- **Only the agent repo's `main` is built on the server.** The agent
  updates itself from the repo in `DOCKOLIN_REPO`, your fork, so whoever can
  merge to the fork's `main` controls the server. Keep that list short.
- **The GitHub App's owner decides which repos are apps.** Keep the App
  private, installable only on your account: every repo of every
  installation is an app.
- **An app repo controls only its own app.** Its config is read from its
  `main` alone. Anyone who can merge there can change that app's
  containers, but not reach outside them.
- **Templates are hardened.** The agent refuses a template whose services
  publish a port, add a capability, run privileged, mount a host path or
  join a network that isn't the app's own. See
  [The rules a template keeps](docs/deploy-config.md#the-rules-a-template-keeps).
- **Apps are kept apart.** Each app has its own networks, subnets, Newts
  and Pangolin sites. See
  [Each app's own networks, Newts and secrets](docs/deploy-config.md#each-apps-own-networks-newts-and-secrets).
- **Secrets never sit on the server in plain text.** An app's secrets stay
  GitHub Actions secrets of its repo. Its secrets workflow encrypts them to
  the server's age key into `.dockolin/secrets.lock.yaml`. The agent
  decrypts one only when a lifecycle phase's command needs it, and hands it
  to that command, on its stdin, in its container's environment or in its
  arguments, never in a file. See [Secrets](docs/deploy-config.md#secrets).
- **PR Previews run only same-repo pull requests.** Fork and Dependabot
  pull requests get no Preview.

## Development

dockolin is TypeScript run by Bun, with a bash `bootstrap`. The checks need
Bun (the version in `package.json`'s `packageManager`) and Node (the version
in `.node-version`), since `tsc`, `oxlint` and `oxfmt` run on Node; the
Compose tests need Docker. CI runs:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run format:check
bun run test
```

See [Developing dockolin](docs/development.md) for the repo layout, the
tests and how releases are cut.
