# How dockolin works

dockolin is a pull agent: one container on your server that deploys your
apps from images GitHub's runners have already built. It polls GitHub every
30 seconds, runs each app's containers with Docker Compose, routes them
through Pangolin, and reports back through GitHub Deployments. Nothing on
GitHub reaches the server, and the server never builds an app's code.

This page explains the parts and how they fit. To set up a server, see
[server-setup.md](server-setup.md). To add an app, see
[adding-an-app.md](adding-an-app.md).

## Concepts

| Term                    | What it is                                                                                                                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App                     | One thing the agent deploys, such as `shop`. Its name is its deploy config's `name`, or else its repo's name, lowercased. Every object the agent makes for it starts with that name: see [The app's name](deploy-config.md#the-apps-name).                                                        |
| App repo                | The GitHub repo an app comes from, such as `you/shop`. A repo is an app repo when your GitHub App is installed on it and its `main` has `.dockolin/deploy.yaml`.                                                                                                                                  |
| Deploy config           | `.dockolin/deploy.yaml` on the app repo's `main`: the app's domain, images, route, health check, Preview pools and installations. See [The config](deploy-config.md#the-config).                                                                                                                  |
| Template                | A Compose file beside the deploy config: one for Previews, `.dockolin/preview.compose.yaml` by default, and one for long-lived installations, `.dockolin/long-lived.compose.yaml` by default. The agent refuses one that breaks its hardening rules: see [Templates](deploy-config.md#templates). |
| Preview                 | A short-lived copy of the app at its own host, from images of one commit. Its data never outlives it: every deploy of a Preview starts from empty volumes.                                                                                                                                        |
| PR Preview              | A Preview of an open pull request, at `pr-<N>.<domain>`, such as `pr-12.shop.example.com`. The agent creates its Deployments itself. See [PR Previews](deployments.md#pr-previews).                                                                                                               |
| Slug Preview            | A Preview that the app's own workflow asks for by a name, its Slug, at `<slug>.<domain>`, such as `checkout.shop.example.com`. It lasts until its time to live runs out. See [Slug Previews](deployments.md#slug-previews).                                                                       |
| Pool                    | An app's PR Previews, or its Slug Previews. Each pool has its own GitHub Deployments environment and its own `cap`, the most Previews of it that run at once.                                                                                                                                     |
| Long-lived installation | A copy of the app that keeps its data, such as Edge at `edge.shop.example.com` or Production at `shop.example.com`. Each has a data volume, `<app>-<environment>-data`, which no deploy removes.                                                                                                  |
| Environment             | A long-lived installation's name in the deploy config, such as `edge` or `production`. It is also the GitHub Deployments environment its Deployments are in.                                                                                                                                      |
| Deployment              | A GitHub Deployment. It is how GitHub and the agent talk: a Deployment asks for a commit to be deployed, and the agent answers with its statuses. See [deployments.md](deployments.md).                                                                                                           |
| Snapshot                | A copy of a long-lived installation's database, taken before each upgrade, in `snapshots/` in its data volume. A failed upgrade restores it. See [Snapshots](deploy-config.md#snapshots).                                                                                                         |
| Reset                   | A Deployment with `reset: true` in its payload, on an environment marked `resettable`: the agent takes a Snapshot, clears the data and runs the app's `firstBoot` again.                                                                                                                          |
| Pangolin site           | A Newt site in your Pangolin org. Each app has two, `<app>-previews` and `<app>-long-lived`, which the agent makes itself. See [Each app's Pangolin sites](deploy-config.md#each-apps-pangolin-sites).                                                                                            |
| Newt                    | Pangolin's tunnel client. Each app has two, one per site, in the Compose project `<app>-newts`. A Newt dials out to Pangolin, so Pangolin can route to the app's containers without any port open on the server.                                                                                  |
| Resource                | A public HTTP resource in Pangolin at one host, such as `edge.shop.example.com`, with one target: the app's routed container, through the site's Newt. The agent makes and removes them.                                                                                                          |
| Agent repo              | The repo the agent runs its own code from and updates itself from: `DOCKOLIN_REPO` in `agent.env`, your fork of dockolin, such as `you/dockolin` (upstream `dkomeza/dockolin` when unset, which your App can't be installed on). See [1. Fork dockolin](server-setup.md#1-fork-dockolin).         |
| Secrets lock            | `.dockolin/secrets.lock.yaml` on the app repo's `main`: the app's GitHub Actions secrets, encrypted to the server's age key by the secrets workflow. See [secrets-workflow.md](secrets-workflow.md).                                                                                              |
| Age recipient           | The public half of the server's age key, `age1…`. The agent logs it on every start, and each app's secrets workflow encrypts to it. See [The server's key](secrets-workflow.md#the-servers-key).                                                                                                  |

## The loop

The agent runs one loop after another. Between two loops it sleeps 30
seconds. The sleep comes after a loop's own work, so a loop that runs a
deploy takes longer than 30 seconds. One loop, in order:

1. **Self-update.** It fetches the agent repo's `main` and, when that isn't
   the commit it runs, rebuilds itself from it. See [Self-update](#self-update).
   A failure here is logged and the loop goes on.
2. **The apps.** It lists every repo the GitHub App is installed on, and the
   apps already on the server, from their Newts' labels. For each repo it
   asks GitHub where `main` is, and reads and checks the deploy config only
   when `main` has moved since the last read. A repo with no `main`, or no
   config on it, isn't an app, which the agent logs once:

   ```text
   you/dockolin: no .dockolin/deploy.yaml on main, so it isn't an app
   ```

   It refuses two repos that claim the same name, or overlapping domains.

3. **Teardown of removed apps.** An app whose repo left the installation, or
   whose config now gives it another name, is counted down for 24 hours,
   then torn down in this step, keeping its data volumes. See
   [Removing an app](adding-an-app.md#removing-an-app).
4. **Upkeep of each app's infrastructure.** For each app, in turn:
   - it finds its two Pangolin sites by their niceIds, and makes or re-keys
     them when needed;
   - it picks the subnets of its two networks, from `172.31.0.0/16`, or reads
     them back from Docker when the networks exist, and brings up
     `<app>-newts`;
   - it reads the templates and, when the config names a secret, the secrets
     lock, at the same commit as the config, and renders each template once
     with sample values to check it. This too happens only when `main` moves,
     or the subnets change;
   - it looks the app's `domain` up among the Pangolin org's domains.

   When any of these fails, that app waits this loop and the others go on.
   When the config or a template is refused, nothing of that app is deployed
   until `main` fixes it. See
   [How the agent reads it](deploy-config.md#how-the-agent-reads-it).

5. **Resources.** It lists every resource in the Pangolin org, and makes each
   long-lived installation's resource when it is missing. An installation
   whose host is held by a resource the agent doesn't own waits, untouched.
   A failure to list the resources fails the whole loop.
6. **Target reconciliation.** On a full loop (see below), and on the first
   loop after an app's `main` moves, it reads the targets of every resource
   it owns for that app, and updates in place any target on the app's own
   site that routes to another container or port, or checks its health
   otherwise than `route` says. See [The route](deploy-config.md#the-route).
7. **Planning.** For each app and each of its pools, it reads what is
   running from Docker's labels, the open pull requests and the Deployments
   from GitHub, and whether the images are on GHCR, and plans what to do.
   A pool whose GitHub reads fail waits this loop; the app's other pools go
   on.
8. **Acting.** It runs the plans one action at a time, in this order:
   - every app's upkeep first: marking Deployments, creating PR Previews'
     Deployments, removing closed, idle or expired Previews, confirming a
     Preview already running at its head, making and deleting Previews'
     resources;
   - then at most one deploy, after removing any Previews it evicts to stay
     within its pool's `cap`, after which the loop ends. A long-lived
     installation's deploy goes before any Preview's. Within an app, the
     environments go in the order the config lists them, and its PR and
     Slug pools take turns. Across apps, the first turn rotates, so one
     app's stream of deploys can't hold back another's.

   A failed action is logged, and the rest go on. The next loop observes
   again and tries whatever is still wrong. See
   [Order and throughput](deployments.md#order-and-throughput).

**Full read loops.** The first loop after a start, and then every 20th loop,
reads every Deployment back to the oldest (up to the newest 2000 per
environment), and checks every resource's
targets. The other loops read Deployments only as far back as the plans
need. At 30 seconds a loop that is about every 10 minutes, and longer when
loops run deploys.

**What stops the agent.** An error in its own settings (a `ConfigError`,
such as a secret file that has become unreadable or empty) that reaches the
loop logs `Loop failed: …` and exits, and Docker restarts the container. A
step that catches its own errors, such as the self-update or a single
action, logs it like any other failure of that step instead. Any other error
that reaches the loop logs `Loop failed: <message>`, and the next loop
starts after the sleep.

## No state of its own

The agent keeps no database and no state file. Everything it needs is
recorded somewhere it reads back on every loop:

| Record                                                                                         | Where                                                          | What it records                                                         |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| The GitHub App's installation                                                                  | GitHub                                                         | Which repos are apps.                                                   |
| Deployments and their statuses                                                                 | GitHub                                                         | What each Preview and installation should run, and how its deploy went. |
| `<app>.preview.{pr,slug,sha,deployed-at}`, `<app>.preview.<service>-digest`                    | Labels on each Preview's containers, networks and volumes      | Which Preview it is, which commit and images it runs, when it deployed. |
| `<app>.long-lived.{environment,sha,deployed-at}`, `<app>.long-lived.<service>-digest`          | Labels on each installation's containers, networks and volumes | Which installation it is, which commit and images it runs.              |
| `<app>.long-lived.deployment`                                                                  | Label on the data volume `<app>-<environment>-data`            | The Deployment whose first boot made the volume.                        |
| `<app>-previews`, `<app>-long-lived`                                                           | Docker networks                                                | The app's subnets.                                                      |
| `dockolin.app`, `dockolin.repo-id`, `dockolin.repo`                                            | Labels on the Newt containers of `<app>-newts`                 | Which apps are on the server, and their repos, even after a restart.    |
| `newts/<app>-previews.env`, `newts/<app>-long-lived.env`                                       | The secrets directory                                          | Each Newt's ID and secret, the only copy.                               |
| Sites' niceIds, `<app>-previews` and `<app>-long-lived`, and resources by host and target site | Pangolin                                                       | The app's sites, and which resources are the agent's.                   |
| `snapshots/`, with the marks `snapshots/restoring` and `snapshots/reset`                       | Each installation's data volume                                | Its Snapshots, a restore that didn't finish, and a Reset under way.     |

So you can stop, restart or recreate the agent at any time, even in the
middle of a deploy. On its next loop it plans from what it reads:

- A Preview whose deploy was cut short is confirmed if it already runs at its
  head with every service up. Otherwise it is deployed again from scratch.
- A long-lived Deployment left `in_progress` is deployed again. A first boot
  that was cut short removes the volume it made and starts over. An upgrade
  that was cut short keeps the Snapshot its first try took.

A few things live only in the agent's memory. A restart loses them, with
these effects:

| In memory                                      | What a restart does                                                                                                                                                                                       |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The teardown countdown of an app that left     | Starts it again from the first loop after the restart, so a restart delays a teardown and never hastens it.                                                                                               |
| The `main` commits whose self-update failed    | Forgets them: the agent tries the agent repo's current `main` again on its first loop.                                                                                                                    |
| The Pangolin domain IDs it has found           | Looks them up again. A domain that is found stays cached until a restart, so if you delete and re-add an app's domain in Pangolin, restart the agent. A domain that isn't found is looked for every loop. |
| Which lines it has logged once                 | Logs every refusal that still holds again, once.                                                                                                                                                          |
| The last good listing of the installation      | Starts with none: if the first listing after a restart fails, no app is deployed that loop, and none is counted down or torn down.                                                                        |
| Each app's parsed config and checked templates | Reads them again from each app's `main`.                                                                                                                                                                  |
| Installation tokens                            | Mints new ones.                                                                                                                                                                                           |
| Whose turn it is to deploy first               | Starts the turns over. Only fairness depends on them.                                                                                                                                                     |

## Self-update

The agent runs the code on its agent repo's `main`, and keeps itself on it.
At the start of every loop it fetches that one branch into its own clone, in
the volume `dockolin-src`. When `main` is another commit than the one it was
built from, a helper container, `dockolin-updater`, rebuilds the agent from
the clone and replaces it:

```text
Self-update: rebuilding on main 1a2b3c4, since main moved on from 9f8e7d6
```

It follows every commit on `main`, not Releases or tags. A commit whose
update fails isn't tried again until `main` moves or the agent restarts. A
failed fetch is logged on every loop, and the agent goes on deploying apps.
The details are in [Self-update](github-app.md#self-update), and updating by
hand in [Updating the agent](server-setup.md#updating-the-agent).

## Security model

### Who controls what

| Who                                          | Controls                                                                         | Because                                                                                                                                                                                                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Whoever can merge to the agent repo's `main` | Everything on the server, as root                                                | The agent runs as root with the Docker socket, which is the host's root power, and it rebuilds itself from every commit on that `main` on its next loop. Protect that branch as you would root on the server.                                                                                 |
| The GitHub App's owner                       | Which repos are apps                                                             | Every repo of every installation of the App is a candidate app. Register the App as **Only on this account**, so only its owner can install it. A public App could be installed by anyone, and their repos would become apps. For an App owned by an organization, its owners can install it. |
| Whoever can merge to an app repo's `main`    | That app's deploy config, templates and secrets lock: that app, and nothing else | The agent reads an app's config only from its `main`, never from a pull request's branch, so a pull request can't change how anything is deployed, its own Preview included.                                                                                                                  |
| Whoever can push a branch to an app repo     | The code that runs in that branch's PR Preview                                   | A same-repo pull request's images run as its Preview, inside the app's own isolation. Pull requests from forks and from Dependabot get no Preview.                                                                                                                                            |
| The app's workflows                          | Which commits run as the app's Slug Previews and installations                   | They create those Deployments, with the images in their payloads. See [deployments.md](deployments.md).                                                                                                                                                                                       |

GitHub never connects to the server: the agent polls, the App has no
webhook, and the agent publishes no port. The Newts dial out to Pangolin.

### What an app can't do

An app's config and templates are checked on every new commit of its `main`,
and refused as a whole when anything breaks the rules:

- **Reach the host.** A template can't build, read files from the agent's
  container, publish a port, run privileged, add a capability, mount a host
  path or another project's volume, or use the host's network, PID or IPC
  namespace. Every service must be `read_only`, keep
  `no-new-privileges:true`, drop every capability and have memory and CPU
  limits. The full list is in
  [The rules a template keeps](deploy-config.md#the-rules-a-template-keeps).
- **Reach another app.** A template may join only its own app's network of
  its kind, `<app>-previews` or `<app>-long-lived`. Both are internal, and
  each app's Newts sit only on its own networks, so Pangolin reaches an app's
  containers only through that app's sites. See
  [Each app's own networks, Newts and secrets](deploy-config.md#each-apps-own-networks-newts-and-secrets).
- **Take over another app's names or hosts.** An app on the server holds its
  name until it is torn down, two repos that claim one name are both
  refused, and so are overlapping domains. No app may be named `dockolin`.
  The agent makes resources only at hosts of the app's own domain, and owns
  only those that target the app's own sites. See
  [Which apps the agent deploys](deploy-config.md#which-apps-the-agent-deploys).
- **Read another app's secrets, or the agent's.** An app's lifecycle commands
  get only the secrets of its own secrets lock, each bound to its repo's
  numeric ID and the secret's name, so a lock or a value copied from another
  repo is refused. They never see the agent's keys or a Newt's settings.

The agent itself never joins an app's network. It runs health checks and
lifecycle commands with `docker compose exec` and `docker compose run`.

### Secrets

- **The agent's own secrets**, the GitHub App's private key, the Pangolin org
  API key and the server's age key, are files in the secrets directory
  (`~/.config/dockolin` by default, mode `0700`, every file `0600`), outside
  the clone. They reach the agent as Compose secrets under `/run/secrets`, so
  none is in its environment or in `docker inspect`. See
  [The secrets directory](server-setup.md#the-secrets-directory).
- **GitHub tokens** are installation tokens, one per repo, that cover only
  that repo, carry only the App's few permissions and expire after an hour.
  They are kept in memory. git gets its token through its environment, never
  on its command line or in the clone's config.
- **The Pangolin key** is an org API key. Give it only the actions the agent
  uses: see [The API key's permissions](server-setup.md#the-api-keys-permissions).
  The agent touches only its apps' own sites, by their niceIds, and the
  resources at its apps' hosts, but the key itself can do whatever its actions allow in
  the org.
- **An app's secrets** are its own GitHub Actions secrets. The secrets
  workflow encrypts them to the server's age key into the secrets lock. The
  agent decrypts one in memory only when a command that names it runs, so no
  app's secret is ever on the server's disk.

### What is public

- **Every resource the agent makes has Pangolin's SSO turned off.** Anyone
  with a Preview's or an installation's URL can reach it. The app's own
  sign-in is the only gate, so keep real data and real credentials out of
  Previews.
- **The images are public, unless the server has a GHCR token.** Without
  one, the agent looks up and pulls images from GHCR anonymously, so every
  image must be a public package. With one, it reads private packages too
  (see [Private images](server-setup.md#private-images)).

## Limits and fixed values

None of these can be set in a deploy config or `agent.env`. Changing one
means changing the code in your fork.

| What                                                               | Value                                                                                                                                                                                              | In                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Sleep between loops                                                | 30 s                                                                                                                                                                                               | `agent/main.ts`                                                                |
| Full read loop                                                     | The first loop, then every 20th                                                                                                                                                                    | `agent/planner.ts`                                                             |
| Deploys per loop                                                   | At most one, across every app and pool                                                                                                                                                             | `agent/act.ts`                                                                 |
| Health check                                                       | Up to 15 tries, 1 s apart, each with a 30 s timeout                                                                                                                                                | `agent/deploy.ts`, `agent/docker.ts`                                           |
| Lifecycle command timeout                                          | 120 s per command                                                                                                                                                                                  | `agent/docker.ts`                                                              |
| `docker compose pull`                                              | 600 s                                                                                                                                                                                              | `agent/docker.ts`                                                              |
| `docker compose up --wait`                                         | `--wait-timeout 60`, so services must be up and healthy within 60 s                                                                                                                                | `agent/docker.ts`                                                              |
| `docker compose down`                                              | 180 s                                                                                                                                                                                              | `agent/docker.ts`, `agent/long-lived-docker.ts`                                |
| `docker compose stop`                                              | 60 s                                                                                                                                                                                               | `agent/docker.ts`, `agent/long-lived-docker.ts`                                |
| Each Snapshot step (take, restore, clear, `pg_dump`, `pg_restore`) | 300 s                                                                                                                                                                                              | `agent/long-lived-docker.ts`                                                   |
| Snapshots kept                                                     | The 5 newest, pruned after each successful deploy that took one                                                                                                                                    | `agent/snapshot.ts`                                                            |
| Teardown of an app whose repo left, or that was renamed            | 24 h after it left, with a reminder every hour                                                                                                                                                     | `agent/teardown.ts`                                                            |
| Range for apps' networks                                           | `172.31.0.0/16`                                                                                                                                                                                    | `agent/subnets.ts`                                                             |
| Each app's networks                                                | A `/26` for Previews (room for 30 containers), a `/28` for installations (6)                                                                                                                       | `agent/subnets.ts`                                                             |
| Slug Preview's time to live                                        | At most 336 h (two weeks); a larger `ttlHours` is cut to it                                                                                                                                        | `agent/slug-planner.ts`                                                        |
| Slug Preview's wait for its images                                 | 1 h, then its Deployment fails with "images never arrived, dispatch again"                                                                                                                         | `agent/slug-planner.ts`                                                        |
| PR Preview's wait for its images                                   | No limit                                                                                                                                                                                           | `agent/main.ts`                                                                |
| Reserved Slugs                                                     | `www`, `api`, `app`, `admin`, `auth`, `mail`, `status`, `preview`, `previews`, `edge`, `prod`, `production`, `staging`, plus the app's name, its installations' hosts and `previews.slug.reserved` | `agent/naming.ts`                                                              |
| Pangolin retries while routing a Preview                           | After 5, 15, 30, 60, 60 and 60 s, on no answer or HTTP 5xx                                                                                                                                         | `agent/deploy.ts`                                                              |
| Pangolin health check (`route.health`)                             | HTTP GET every 30 s, 5 s timeout                                                                                                                                                                   | `agent/pangolin.ts`                                                            |
| Pangolin SSO                                                       | Off on every resource                                                                                                                                                                              | `agent/pangolin.ts`                                                            |
| Newt image                                                         | `fosrl/newt:1.18.1`, pinned by digest                                                                                                                                                              | `agent/newts.ts`                                                               |
| Bringing up `<app>-newts`                                          | 5 min timeout                                                                                                                                                                                      | `agent/newts.ts`                                                               |
| Each call to GitHub, GHCR or Pangolin                              | 30 s timeout                                                                                                                                                                                       | `agent/github.ts`, `agent/github-app.ts`, `agent/ghcr.ts`, `agent/pangolin.ts` |
| Deployments read per environment                                   | The newest 2000 (20 pages of 100)                                                                                                                                                                  | `agent/github.ts`                                                              |
| Deployment status descriptions                                     | Cut to 140 characters                                                                                                                                                                              | `agent/github.ts`                                                              |
| Installations and repos listed                                     | At most 50 pages of 100 per listing                                                                                                                                                                | `agent/github-app.ts`                                                          |
| Pangolin resources listed                                          | At most 50 pages of 100                                                                                                                                                                            | `agent/pangolin.ts`                                                            |
| Installation token                                                 | Reused until it has 10 min left                                                                                                                                                                    | `agent/github-app.ts`                                                          |
| Self-update fetch                                                  | 300 s                                                                                                                                                                                              | `agent/clone.ts`                                                               |
| Self-update helper                                                 | 20 min; a new agent waits up to 5 min on start for the old helper to finish                                                                                                                        | `agent/helper.ts`                                                              |
| Rendered Compose files                                             | Under `/tmp/dockolin` in the agent's container, kept 1 h                                                                                                                                           | `agent/template.ts`                                                            |
| Registry                                                           | GHCR only, `ghcr.io/<owner>/<name>`, public packages, or private ones with a GHCR token                                                                                                            | `agent/app-config.ts`, `agent/ghcr.ts`                                         |
| GitHub                                                             | github.com only (`https://api.github.com`), not GitHub Enterprise Server                                                                                                                           | `agent/github.ts`, `agent/github-app.ts`                                       |
| Branch                                                             | `main` only, for app repos and the agent repo                                                                                                                                                      | `agent/github.ts`, `agent/clone.ts`                                            |
| PR Previews                                                        | Same-repo pull requests only; none for forks or `dependabot[bot]`                                                                                                                                  | `agent/planner.ts`                                                             |
| PR Preview images                                                  | Built for `linux/amd64` only, so PR Previews need an x86_64 server                                                                                                                                 | `.github/workflows/images.yml`                                                 |
| App name                                                           | 1 to 30 lowercase letters and digits, from a letter; not `dockolin`                                                                                                                                | `agent/app-config.ts`                                                          |
| Agents per Docker host                                             | One: the names `dockolin`, `dockolin-agent`, `dockolin-src` and `dockolin-updater` are fixed                                                                                                       | `agent.compose.yaml`, `agent/helper.ts`                                        |
| Docker socket                                                      | `/var/run/docker.sock`                                                                                                                                                                             | `agent.compose.yaml`, `agent/helper.ts`                                        |
| Self-update helper's network                                       | Docker's default `bridge`                                                                                                                                                                          | `agent/helper.ts`                                                              |
