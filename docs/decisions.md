# Decisions

The agent's design was decided in banki, before the agent left it, and those
decisions stay recorded there, in banki's ADRs. They aren't copied here: they
also decide things that are only banki's own (its Slug workflow, its Releases,
its sign-in cookie). banki has since moved onto the shared agent, and is now
one app among others: [docs/examples/banki/](examples/banki/) is its deploy
config, kept here as the worked example.

An `ADR-00xx` in this repo, in the code or the docs, is one of banki's:

| ADR                                                                                                                                     | What it decided                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [ADR-0008](https://github.com/dkomeza/banki/blob/main/docs/adr/0008-previews-pulled-by-an-agent-on-the-home-server.md)                  | Previews are pulled from prebuilt images by an agent on the server: GitHub never reaches the server.                       |
| [ADR-0009](https://github.com/dkomeza/banki/blob/main/docs/adr/0009-the-pull-agent-updates-itself-through-a-helper-container.md)        | The agent updates itself from its own clone of `main`, through a helper container.                                         |
| [ADR-0011](https://github.com/dkomeza/banki/blob/main/docs/adr/0011-slug-previews-dispatched-from-main-in-a-pool-of-their-own.md)       | Slug Previews are dispatched from `main` and run in a pool of their own.                                                   |
| [ADR-0017](https://github.com/dkomeza/banki/blob/main/docs/adr/0017-edge-follows-main-and-releases-promote-its-images-to-production.md) | Edge follows `main`, a Release promotes Edge's images to Production, and both are deployed with a Snapshot and a rollback. |

## What changed since

Each still holds, with these changes made since the agent left banki. Where
an ADR and this repo's docs disagree, the docs say how the agent works now.

- **One agent for many apps.** What the ADRs say of banki, the agent now does
  for each app the GitHub App is installed on. Each app has its own names,
  networks, Newts, Pangolin sites and secrets, so no app reaches another's
  containers
  ([deploy-config.md](deploy-config.md#each-apps-own-networks-newts-and-secrets)).
  Where ADR-0008 has one shared `banki-previews` network, each app has
  `<app>-previews`.
- **The templates come from each app's `main`.** ADR-0008 baked banki's
  Preview template into the agent's image. The agent now reads each app's
  deploy config and templates from that app's `main`, never from a pull
  request's branch, and refuses a template that breaks the hardening rules
  ([deploy-config.md](deploy-config.md#the-rules-a-template-keeps)).
- **A GitHub App instead of a PAT.** ADR-0008's agent called GitHub with a
  fine-grained PAT. It now gets a token per repo from a GitHub App, which
  expires after an hour ([github-app.md](github-app.md)).
- **The agent updates itself from the agent repo.** ADR-0009's agent fetched
  banki's `main` anonymously and rebuilt when `deploy/preview/` changed. It
  now fetches the agent repo's `main` with an installation token, and
  rebuilds whenever `main` moves. It knows its commit from `DOCKOLIN_COMMIT`,
  not `BANKI_PREVIEW_COMMIT`
  ([github-app.md](github-app.md#self-update)).
- **The agent repo is a setting.** The agent first updated itself from
  `dkomeza/dockolin`, fixed in its code. A GitHub App set to "Only on this
  account" can't be installed on another account's repo, so an operator on
  another account could never fetch it, and their agent never updated
  itself. The agent repo is now `DOCKOLIN_REPO` in `agent.env`, as
  `owner/name`, which `bootstrap` asks for last; unset, it is
  `dkomeza/dockolin`. An operator forks dockolin, installs their App on the
  fork and names it there, so whoever can merge to the fork's `main` decides
  what runs as root on their server
  ([server-setup.md](server-setup.md#1-fork-dockolin)).
- **Images are built by one shared workflow.** ADR-0017's multi-arch `main`
  builds and sweep, and the PR builds and cleanup, are this repo's
  [images workflow](images-workflow.md), which each app calls.
- **Snapshots have strategies.** ADR-0017's Snapshot is SQLite's
  `VACUUM INTO`. An app's deploy config now picks `sqlite` or `postgres`
  ([deploy-config.md](deploy-config.md#snapshots)).
- **Apps hook into a deploy through lifecycle phases.** ADR-0017's new images
  migrate on their start, and banki's own agent seeded a fresh Preview or
  Edge. Each app's deploy config now has `beforeStart` (before every `up`,
  such as migrations), `firstBoot` (on a fresh database, what `seed` was) and
  `afterHealthy` (once healthy, and its failure only logs), run in the app's
  own containers. The Snapshot and its restore stay the agent's own
  ([deploy-config.md](deploy-config.md#lifecycle-phases)).
- **The agent picks each app's subnets.** ADR-0008's `banki-previews` was on
  a `/24` chosen by hand, and so, for a while, were each app's two networks,
  in its line of the server's list of apps, since gone (see below). The
  agent now picks them itself, from `172.31.0.0/16`, from the top down: a
  `/26` for an app's Previews network and a `/28` for its long-lived
  network, clear of every Docker network on the server. The networks are
  the record: once one exists, the agent reads its subnet back from Docker,
  and there is no state file. A deploy config whose Previews or environments don't fit is refused
  ([deploy-config.md](deploy-config.md#each-apps-subnets)).
- **The agent makes each app's Pangolin sites.** ADR-0008's Previews site and
  Newt, and each app's two sites after it, were made by hand, with their Newt
  IDs and secrets typed into `bootstrap`. The agent now makes each app's
  `<app>-previews` and `<app>-long-lived` sites through Pangolin's Integration
  API, writes their Newts' settings to `newts/` itself, and re-keys a site
  whose settings were lost. The sites' niceIds are the record, as the networks
  are for the subnets. It also makes each long-lived installation's resource,
  which was made by hand. Only the app's domain, DNS and certificates stay
  manual ([deploy-config.md](deploy-config.md#each-apps-pangolin-sites)). To
  write `newts/`, the host user's directory, the agent keeps `DAC_OVERRIDE`
  besides `DAC_READ_SEARCH`: the Docker socket already gives it the host's
  root power, and every other mount is read-only or root's own, so it
  reaches nothing more.
- **The GitHub App's installation is the list of apps.** After ADR-0008's
  single app, the apps were a file on the server, `apps`, with a line per
  app, read once on start, so adding one also took a restart. The agent now
  lists the repos its GitHub App is installed on, on every loop, and a repo
  with a deploy config on its `main` is an app. The App is private, so only
  the App's owner can install it on a repo, which makes the installation as
  safe an allowlist as the file was. Repos are known by their numeric IDs, so a
  rename is safe. An app's name is its config's `name`, or else its repo's:
  an app on the server keeps its name while its repo is installed, and two
  installed repos that claim a name nobody holds, or overlapping domains, are
  both refused. Removing a repo from the installation, or changing its app's
  name, stops the old app's deploys at once, and tears it down after 24
  hours, keeping its installations' data volumes
  ([adding-an-app.md](adding-an-app.md#removing-an-app)).
- **An app's secrets are its GitHub Actions secrets.** banki's own agent
  read its Preview and Edge credentials from files beside its own secrets,
  which `bootstrap` wrote, and for a while each app had a directory of them
  on the server, `app-secrets/<app>`, written by hand. A deploy config's
  `{ secret: NAME }` now names a GitHub Actions secret of the app's repo.
  The GitHub App can't read secrets' values, so the app calls this repo's
  secrets workflow, which encrypts each one the config names with age, to
  the server's key, bound to the repo's ID and the secret's name, into
  `.dockolin/secrets.lock.yaml` in a pull request. The agent reads the lock
  from `main`, beside the config, and decrypts a value in memory only when a
  command needs it, so no app's secret is on the server's disk, and
  `bootstrap` sets up the agent alone, naming no app
  ([secrets-workflow.md](secrets-workflow.md)).
- **dockolin's own names.** The agent's Compose project, which ADR-0009's
  helper rebuilds, is `dockolin`, not `banki-preview`: its source volume is
  `dockolin-src`, its image `dockolin-agent`, its helper `dockolin-updater`,
  and its secrets directory `~/.config/dockolin`.
- **Pools are per app.** ADR-0011's Slug pool and ADR-0017's long-lived pool
  are optional parts of each app's deploy config, with the limits that banki's
  `agent.env` used to set.
