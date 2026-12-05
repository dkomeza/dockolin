# The deploy config

Each app that the agent deploys keeps a deploy config on its `main`:
`.dockolin/deploy.yaml`, with its Compose templates beside it. The agent reads
them on every loop, from `main` only and never from a pull request's branch, so
a pull request can't change how it is deployed, its own Preview included.

banki's config is the worked example: [deploy.yaml](examples/banki/.dockolin/deploy.yaml),
[preview.compose.yaml](examples/banki/.dockolin/preview.compose.yaml) and
[long-lived.compose.yaml](examples/banki/.dockolin/long-lived.compose.yaml).
`example.test.ts` renders them the way the agent does. It checks that the
result is what banki's own agent ran, so banki's running containers carry on
under the shared agent.

## How the agent reads it

On every loop (every 30 s):

1. It lists the repos the GitHub App is installed on
   ([github-app.md](github-app.md)). A repo whose `main` has
   `.dockolin/deploy.yaml` is an app. Any other, such as `dkomeza/dockolin`
   itself, isn't, and the agent says so once.
2. For each app, it asks GitHub where the app's `main` is, using the GitHub
   App's installation token for that repo.
3. It reads `.dockolin/deploy.yaml`, the templates it names and, when the
   config names a secret, the secrets lock `.dockolin/secrets.lock.yaml`,
   through the Contents API, at that one commit, so a loop never mixes two
   versions. It reads them again only when `main` moves.
4. It checks the config and renders each template once with sample values (see
   [Templates](#templates)).

If the config or a template is refused, that app is skipped until `main`
changes, and the agent logs why once:

```text
banki: the deploy config at main 1a2b3c4 is refused, so nothing of dkomeza/banki is deployed until main fixes it: .dockolin/preview.compose.yaml: services.api is refused: it publishes a port
```

Nothing of that app is deployed, torn down or marked meanwhile. Its running
containers keep running. Every other app carries on. If GitHub can't be read,
the agent logs that too, and tries again on the next loop.

## Which apps the agent deploys

The apps are the repos the agent's GitHub App is installed on, with a deploy
config on their `main` (BAN-119). The App is private, so only dkomeza can
install it on a repo: its installation is as safe a list as a file on the
server, and there is nothing to write on the server, nor any restart. See
[adding-an-app.md](adding-an-app.md) for adding and removing one.

If the agent can't list the installation's repos, it logs why, keeps the last
list it had, and tears nothing down.

### The app's name

The app's name is its config's `name`, or else its repo's name, lowercased:
`dkomeza/banki` is `banki`, with no `name` needed. A name is 1 to 30
lowercase letters and digits, starting with a letter, with no hyphen. A repo
whose name isn't one, such as `dkomeza/my-app`, needs `name` in its config,
or its config is refused. No app may be named `dockolin`, from its config or
its repo: that is the agent's own name, which its Compose project and its
volume `dockolin-src` start with.

Every name of the app's objects starts with it: `banki-pr-5`,
`banki-edge-data`, `banki-previews`, `banki.preview.sha`, its two Pangolin
sites, `banki-previews` and `banki-long-lived`, and its Newts' settings,
`newts/banki-previews.env`. It has no hyphen, so one app's `<name>-` prefix is
never the start of another's.

So one repo can't take over another app's containers by naming itself after
it:

- **An app on the server holds its name.** While its repo is installed, no
  other repo gets the name, even while that repo's config is refused,
  deleted or can't be read, and its own repo always gets it back. The agent
  knows a repo by its numeric ID, so a rename or a transfer within the
  installation keeps it. An app being torn down holds its name too, until
  the teardown ends (see [Removing an app](adding-an-app.md#removing-an-app)).
- **Two installed repos that claim a name nobody holds are both refused,**
  and so are two whose domains are the same, or one under the other, since
  each would own the other's Pangolin resources.

The agent logs one line for each refusal while it lasts, saying which repo
holds the name or claims it too, and the refused apps wait until one of them
moves:

```text
banki: nothing of someone/fork is deployed while dkomeza/banki holds the name banki
banki: nothing of dkomeza/banki is deployed while someone/fork claims the name banki too
```

Nothing else remembers who had a name. A repo that changes its app's name
waits until the old name's app is torn down: see
[Renaming a repo, or an app](adding-an-app.md#renaming-a-repo-or-an-app).

An app's networks' subnets and its Pangolin sites aren't set anywhere: the
agent picks the subnets (see [Each app's subnets](#each-apps-subnets)) and
makes the sites (see [Each app's Pangolin sites](#each-apps-pangolin-sites)).

## Each app's own networks, Newts and secrets

Two apps on one server never reach each other's containers. As banki's
Previews and long-lived installations were already kept apart, each app has
its own of everything (BAN-113):

| What                   | Its name                                                 | What it is                                                                                                                        |
| ---------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Its Previews network   | `<app>-previews`                                         | Internal, on a `/26` of its own. Each Preview's routed container joins it, and the app's Previews Newt is on it at `.2`.          |
| Its long-lived network | `<app>-long-lived`                                       | Internal, on a `/28` of its own. Each installation's routed container joins it, and the app's long-lived Newt is on it at `.2`.   |
| Its Newts              | the project `<app>-newts`                                | One Newt for its Previews site and one for its long-lived site, each on its network and a network of their own to reach Pangolin. |
| Its secrets            | `.dockolin/secrets.lock.yaml`, on its `main`             | Its GitHub Actions secrets, encrypted to the server's key, bound to its repo: see [Secrets](#secrets).                            |
| Its Pangolin sites     | `<app>-previews`, `<app>-long-lived`                     | Newt sites, by niceId and name. The agent makes them: see [Each app's Pangolin sites](#each-apps-pangolin-sites).                 |
| Its Newts' settings    | `newts/<app>-previews.env`, `newts/<app>-long-lived.env` | Each Newt's `PANGOLIN_ENDPOINT`, `NEWT_ID` and `NEWT_SECRET`, written by the agent. No lifecycle phase can read them.             |

The agent keeps each app's `<app>-newts` project up itself, on every loop,
before it looks at the app, once it has found or made the app's sites: it is
rendered from the app's name and repo and the subnets the agent picked for
it, never from the app's repo's files. Its Newts carry the labels
`dockolin.app`, `dockolin.repo-id` (the repo's numeric ID on GitHub, the
key) and `dockolin.repo` (its full name, for people): they are how the agent
finds an app whose repo has left the installation, even after a restart. If
it can't be brought up, the agent logs why once and that app's deploys wait.
A Newt is recreated when its settings change, so a re-keyed site's new
secret takes effect on the same loop.

### Each app's Pangolin sites

Each app has two Newt sites in Pangolin, `<app>-previews` for its Previews and
`<app>-long-lived` for its long-lived installations, each served by one of its
Newts. The agent makes them through Pangolin's Integration API (BAN-121). The
sites' niceIds are the record: on every loop, before it brings up
`<app>-newts`, the agent finds each site by its niceId, and makes it when it
is missing. Pangolin gives out a Newt's secret only when the site is made, so
the Newt's env file in `newts/` is the only copy, and it heals itself:

- **A site that is missing**, a new app's or one deleted by hand, is made, and
  its Newt's file written anew.
- **A site whose file is missing, or holds another Newt's ID,** is re-keyed
  with a new secret the agent chooses, which disconnects any Newt still on the
  old one, and its file is written. The file is written aside first, so a file
  that can't be written never costs the running Newt its secret.
- **A file with another endpoint** than `NEWT_ENDPOINT` in `agent.env` is
  rewritten, keeping its Newt's ID and secret.

Nothing hand-made is adopted or special-cased: a site of the right niceId is
the app's, whoever made it. A site of the right niceId that isn't a Newt site,
or has no Newt, is refused, and the app waits until it is deleted. When
Pangolin or a file fails, the agent logs why once and that app's deploys wait.

Each long-lived installation also gets its resource from the agent: an HTTP
resource at the environment's `host`, on the app's long-lived site, with SSO
off (the app's own sign-in is the gate), targeting
`<app>-<environment>-<route.service>-1` on `route.port`, with a health check
when `route.health` is set ([The route](#the-route)). It is made when it is
missing, on every loop, whether or not the installation runs yet. It is never
deleted when an environment leaves the config: only the app's teardown removes
it. A resource at the host is the agent's when it targets the app's long-lived
site. When a resource the agent doesn't own holds the host, the agent logs it
once, and that installation waits, untouched, until the host is free. So does
an installation whose resource couldn't be made this loop.

Docker hands out addresses on each network from its upper half only (on a
`/26` such as `172.31.255.192/26`, from `172.31.255.224/27`), so no container
that starts before its Newt after a reboot can take the Newt's `.2` and become
the proxy every routed container trusts. A template gets that address as
`DOCKOLIN_PROXY` (see [Templates](#templates)).

### Each app's subnets

The agent picks each app's two subnets itself (BAN-120). The range
`172.31.0.0/16` is kept for apps' networks: use it for nothing else on the
server.

**Keep Docker's own networks out of it.** Docker's default address pools end
with `172.31.0.0/16`: every network made without a subnet, such as each
Preview's `<project>_default`, takes the next free `/16` of
`172.17.0.0/16` to `172.31.0.0/16`, then `/20`s of `192.168.0.0/16`. Once a
server has handed out `172.17` to `172.30`, the next such network takes
`172.31.0.0/16` whole, and from then on no app's new network has a block. So,
before the first app, give Docker pools without it in `/etc/docker/daemon.json`.
These keep every other default:

```json
{
  "default-address-pools": [
    { "base": "172.17.0.0/16", "size": 16 },
    { "base": "172.18.0.0/15", "size": 16 },
    { "base": "172.20.0.0/14", "size": 16 },
    { "base": "172.24.0.0/14", "size": 16 },
    { "base": "172.28.0.0/15", "size": 16 },
    { "base": "172.30.0.0/16", "size": 16 },
    { "base": "192.168.0.0/16", "size": 20 }
  ]
}
```

Then restart Docker (`sudo systemctl restart docker`). The pools apply only to
networks made after the restart: a network already in the range keeps its
subnet until it is removed. When no block is free, the agent's log line names
what holds the range, such as
`no /26 is free in 172.31.0.0/16 for pop-previews: banki-pr-12_default holds 172.31.0.0/16`.

- **The sizes.** Each app gets a `/26` (64 addresses) for `<app>-previews` and
  a `/28` (16 addresses) for `<app>-long-lived`, banki included. Its Newt sits
  at the block's `.2`, and Docker hands out only the upper half, taking its
  first address for the gateway and leaving out its last, the broadcast. That
  leaves room for 30 routed containers of its Previews and 6 of its
  installations.
- **Picking a block.** For a network that doesn't exist yet, the agent takes
  the highest free block of that size in the range: the first app on a server
  gets `172.31.255.192/26` and `172.31.255.176/28`. A block that overlaps the
  subnet of any Docker network on the server is skipped, and so is one already
  picked for another app in the same loop. Host routes aren't checked. When no
  block is left, that app's deploys wait, and the agent logs why.
- **The networks are the record.** There is no state file. `<app>-newts`
  creates the two networks, and from then on the agent reads each one's subnet
  back from Docker and renders it unchanged, so an app keeps its subnets
  across restarts. A network that already has another size, such as a `/24`,
  keeps it. Only a missing network gets a new block: remove one, and the next
  loop makes it again, maybe on another block.
- **A config must fit.** The agent refuses a deploy config whose Previews or
  installations don't fit the app's networks. `previews.pr.cap` plus
  `previews.slug.cap`, times the Preview template's services that join
  `<app>-previews`, must fit the Previews network. The number of
  `longLived.environments`, times the long-lived template's services that join
  `<app>-long-lived`, must fit the long-lived one. The refusal names the limit:

```text
pop: the deploy config at main 1a2b3c4 is refused, so nothing of dkomeza/pop is deployed until main fixes it: pop-previews, on 172.31.255.64/26, has room for 30 containers, but its Previews (pr.cap 10 + slug.cap 10, 2 services on it each) need 40
```

To see an app's subnets, inspect its networks:

```sh
docker network inspect pop-previews pop-long-lived --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{.IPRange}}{{end}}'
```

The agent also logs a line when it makes a network on a new block:

```text
pop: made pop-previews on 172.31.255.64/26, a block of its own
```

What keeps the apps apart:

- A Preview template may join one external network, `<app>-previews`, and a
  long-lived template only `<app>-long-lived`. Any other is refused: another
  app's network, the app's own of the other kind, or the agent's.
- Both networks are internal, and a Preview's own network is too, so a Preview
  has no way out, to another app or anywhere else.
- Pangolin routes to a container by name, through the Newt of the site the
  resource is on. The agent makes an app's Previews' resources only on the
  app's own Previews site, whose Newt is only on the app's Previews network,
  and its installations' only on its own long-lived site, whose Newt is only
  on its long-lived network. Of the org's sites it touches only its apps'
  own, by their niceIds.
- The agent joins none of them: it runs `docker compose exec` instead.
- An app's lifecycle phases get only the secrets of its own secrets lock,
  each bound to its repo's ID, never the agent's own secrets nor a Newt's.

`agent/isolation.test.ts` starts two apps' networks, Newts, Previews and
installations, the way the agent does, and checks that a Preview of either
can't reach any container of the other's, by address or by name. On a daemon
that keeps containers off internal networks they aren't on, as Docker on
Linux does, it also checks that an installation, which reaches the internet,
can't reach the other app's Previews. OrbStack doesn't, so there that check is
skipped.

## The config

Unknown keys are refused anywhere in the file, so a typo fails loudly. The
agent never ignores it.

| Field       | Required         | What it says                                                                                     |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| `name`      | no               | The app's name, when it isn't its repo's: see [The app's name](#the-apps-name).                  |
| `domain`    | yes              | Previews live at `pr-<N>.<domain>` and `<slug>.<domain>`.                                        |
| `services`  | yes              | The images CI builds, one per service: `<name>: { image: ghcr.io/<owner>/<name> }`, with no tag. |
| `route`     | yes              | `{ service, port, health? }`: see [The route](#the-route).                                       |
| `health`    | yes              | `{ service, command, commit? }`: see [The health check](#the-health-check).                      |
| `previews`  | one of these two | The Preview pools: see below.                                                                    |
| `longLived` | one of these two | The long-lived installations: see below.                                                         |

Every service that the config names (in `route`, `health` or a lifecycle
phase's command) must be in the template it runs in.

### `previews`

| Field          | Required | What it says                                                                                            |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `template`     | no       | The Preview template's path in the repo. Default `.dockolin/preview.compose.yaml`.                      |
| `firstBoot`    | no       | Commands run on every fresh Preview, after `beforeStart`: see [Lifecycle phases](#lifecycle-phases).    |
| `beforeStart`  | no       | Commands run on every deploy of a Preview, before it starts: see [Lifecycle phases](#lifecycle-phases). |
| `afterHealthy` | no       | Commands run once a Preview is healthy and routed: see [Lifecycle phases](#lifecycle-phases).           |
| `pr`           | one of   | PR Previews: `environment`, `cap`, `idleDays`, `resources`.                                             |
| `slug`         | the two  | Slug Previews ([ADR-0011](decisions.md)): `environment`, `cap`, `reserved`, `resources`.                |

- `environment`: the GitHub Deployments environment, such as `preview` or
  `slug-preview`. The agent creates a PR Preview's Deployments itself. An app's
  slug-preview workflow creates the Slug Previews' Deployments, with the
  payload `{ slug, ref, sha, ttlHours }`.
- `cap`: how many of the pool's Previews run at once. A deploy into a full
  pool evicts the pool's oldest Preview.
- `idleDays`: a PR Preview is removed this many days after its last deploy.
  Decimals are allowed: `0.01` is about 15 minutes.
- `reserved`: names that no Slug may take, on top of the agent's own list
  (`www`, `api`, `app`, `admin`, `auth`, `mail`, `status`, `preview`,
  `previews`, `edge`, `prod`, `production`, `staging`), the app's own name, and
  the hosts of its long-lived installations.
- `resources`: the memory and CPU limits of each built service, as
  `<service>: { memory: 128m, cpus: 0.5 }`. Memory is whole `m` or `g`, at
  least `6m`.

### `longLived`

| Field          | Required | What it says                                                                                    |
| -------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `template`     | no       | The long-lived template's path in the repo. Default `.dockolin/long-lived.compose.yaml`.        |
| `snapshot`     | yes      | `sqlite` or `postgres`, with their fields: see [Snapshots](#snapshots).                         |
| `resources`    | no       | Each built service's limits, as for a Preview pool. The same for every installation.            |
| `environments` | yes      | The installations, in deploy order. When two have a deploy waiting, the first one's goes first. |

Each environment:

| Field          | Required | What it says                                                                                                                                                 |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`         | yes      | The GitHub Deployments environment, and the installation's name: project `<app>-<name>`, volume `<app>-<name>-data`. Not `newts`, nor `pr-…` or `slug-…`.    |
| `host`         | yes      | The app's domain, or one name under it, such as `edge.<domain>`.                                                                                             |
| `resettable`   | no       | Whether a Deployment with `reset: true` in its payload clears the data and runs `firstBoot` again. Needs a `firstBoot`: a `beforeStart` alone doesn't count. |
| `firstBoot`    | no       | Commands run on its first boot, and after a Reset clears its data: see [Lifecycle phases](#lifecycle-phases).                                                |
| `beforeStart`  | no       | Commands run on every deploy, before it starts, such as migrations.                                                                                          |
| `afterHealthy` | no       | Commands run once its health check passes, such as warming a cache.                                                                                          |
| `variables`    | no       | Interpolation variables for its template, such as `RELEASE: "true"`. Uppercase; none of `DOCKOLIN_…`, `COMPOSE_…`, `DOCKER_…`, `PATH`, `HOME` and the like.  |

An installation's Deployment carries the images in its payload, as
`{ sha, <service>: <digest>, … }`, with one digest for each built service. A
Deployment with any other payload is marked `failure` with "invalid payload".

## Templates

A template is plain Compose: services, networks, volumes and `x-`
extensions. It holds only what is the app's own: each service's environment,
networks, volumes, tmpfs, `depends_on`, `pids_limit`, and its hardening.

The agent sets the rest itself, after it renders the template:

- **Each built service's image**, pinned by digest: `ghcr.io/<owner>/<name>@sha256:…`.
  A built service's `image` in the template is refused. Any other service, such
  as a database, names its own image.
- **The labels** it finds the project by, on every service and on every network
  and volume the project makes: `<app>.preview.{pr,slug,sha,deployed-at}` and
  `<app>.preview.<service>-digest` for a Preview, and
  `<app>.long-lived.{environment,sha,deployed-at}` and
  `<app>.long-lived.<service>-digest` for an installation.
- **The memory and CPU limits** of each built service, from `resources`. A
  service without a limit, from either the config or the template, is refused.
- **A long-lived installation's data volume**: the template must define a
  volume named `data`, and the agent makes it the external volume
  `<app>-<environment>-data`, which it creates on the first boot. No `down` can
  remove it.

A template may use these variables, and no others, so the agent's own
environment never reaches it:

| Variable                      | Preview template                     | Long-lived template      |
| ----------------------------- | ------------------------------------ | ------------------------ |
| `DOCKOLIN_HOST`               | `pr-<N>.<domain>`, `<slug>.<domain>` | the environment's `host` |
| `DOCKOLIN_SHA`                | the commit it runs                   | the commit it runs       |
| `DOCKOLIN_DEPLOYED_AT`        | when this deploy started (ISO 8601)  | the same                 |
| `DOCKOLIN_PROXY`              | its Previews Newt's address          | its long-lived Newt's    |
| `DOCKOLIN_POOL`               | `pr` or `slug`                       |                          |
| `DOCKOLIN_KEY`                | the PR number, or the Slug           |                          |
| `DOCKOLIN_ENVIRONMENT`        |                                      | the environment's `name` |
| the environment's `variables` |                                      | as the config sets them  |

### The rules a template keeps

The agent runs as root against the host's Docker, and it renders the template
in its own container. So a template is refused, and its app stops, when it
breaks any of these rules.

Before rendering, the agent refuses anything that would make Compose read a
file in the agent's container, or that would reach outside the project:

- `build`, `env_file`, `label_file`, `extends`, `secrets` and `configs`, on a
  service or at the top level, and `include` and `name` at the top level;
- `container_name`, `volumes_from`, `privileged`, `cap_add`, `devices`,
  `network_mode`, `pid`, `ipc`, `uts`, `userns_mode`, `cgroup`, `cgroup_parent`
  and `ports`;
- a volume with a `name`, a `driver`, `driver_opts` or `external`. Any of these
  could reach another project's data or a host path;
- a network of the project's own with a `name`, a `driver` or `driver_opts`.

After rendering, it refuses every service that doesn't keep the same hardening
as banki's containers:

- no published port: Pangolin routes to the container by name;
- `read_only: true`;
- `security_opt: [no-new-privileges:true]`, and nothing that turns a
  confinement off (`seccomp=unconfined`, `apparmor=unconfined`,
  `label=disable`);
- `cap_drop: [ALL]`, and no `cap_add`;
- no mount but the project's own volumes and tmpfs. Even a relative path
  renders as a bind mount of the agent's files, so it is refused;
- one container per service: no `deploy.replicas` or `scale` above 1. The
  agent routes to, snapshots and runs commands in `<service>-1` only, and each
  app's networks have room for one container per service (see
  [Each app's subnets](#each-apps-subnets));
- no external network but its app's own of its kind: `<app>-previews` for a
  Preview template, `<app>-long-lived` for a long-lived one. See
  [Each app's own networks, Newts and secrets](#each-apps-own-networks-newts-and-secrets).

## Lifecycle phases

An app runs its own commands at three points of a deploy, its lifecycle
phases. Each sits under `previews`, and under each long-lived environment.
Each is a list of commands, each run in a one-off container of its service
(`docker compose run --rm -T <service> …`), in order, with a 120 s timeout. A
phase stops at its first failing command.

| Phase          | When it runs                                                                      | What its failure does                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `beforeStart`  | On every deploy, before `up`: migrations, say.                                    | Fails the deploy, with `<name> exited <code>`: a Preview is stopped, a first boot is removed, an upgrade rolls back to its Snapshot.             |
| `firstBoot`    | On a fresh database, after `beforeStart`: a Preview's, a first boot's, a Reset's. | Fails the deploy, the same way.                                                                                                                  |
| `afterHealthy` | Once the health check passes: warming a cache or notifying, say.                  | Only logs. The Deployment stays `success`, its description noting it: `deployed 1a2b3c4, warm exited 1`. The phase's later commands are skipped. |

```yaml
previews:
  beforeStart: &migrate
    - name: migrate
      service: api
      command: [bun, run, banki, migrate]
  firstBoot:
    - name: setup
      service: api
      command: [bun, run, banki, setup, --email, { secret: BANKI_PREVIEW_EMAIL }, --password-stdin]
      stdin: { secret: BANKI_PREVIEW_PASSWORD }
longLived:
  environments:
    - name: edge
      beforeStart: *migrate
```

Commands shared between environments repeat, or use a YAML anchor, as
`&migrate` and `*migrate` above.

Each command runs in a container named `<project>-<phase>-<place>-<deploy's
start>`, such as `banki-edge-beforestart-1-1792497600000`. A command that
times out leaves that container running, so the agent removes it, and a
failed deploy removes every one-off container of the project before it stops,
restores or removes anything, so none writes on under a restored Snapshot.

`beforeStart` always runs before `firstBoot`, so the schema exists before
`firstBoot` writes to it. The order of each deploy:

- **A Preview**: down, pull, `beforeStart`, `firstBoot`, up, health, route,
  `afterHealthy`.
- **An installation's first boot**: volume, pull, `beforeStart`, `firstBoot`,
  up, health, `afterHealthy`.
- **An installation's upgrade**: pull, stop, Snapshot, then `beforeStart`; or,
  on a Reset, clear, `beforeStart`, `firstBoot`, and the Reset's end marked.
  Then up, health, `afterHealthy`.
- **A Preview's confirm**, of one already running at its head, and **a
  rollback** run no phase. A rollback puts back the Snapshot and the previous
  images only.

A failed `afterHealthy` never stops or rolls back anything: the new version
already serves and writes data, and a rollback to the Snapshot would drop
those writes. Its note is `<name> exited <code>` or `<name> timed out`, after
`deployed 1a2b3c4` or, on a Reset, `reset to 1a2b3c4`. The detail goes to the
agent's log.

The Snapshot is never a phase: it stays the agent's own. A restore must work
even when the app's new image is the one that failed, so it never runs in an
app's container.

`{ secret: NAME }` is replaced by the app's GitHub Actions secret `NAME`
when the command runs: see [Secrets](#secrets). A secret in `stdin` goes
nowhere else. Put real secrets there, never in `command`, which shows in
`docker inspect` and `ps`. Without a name, a command is named by its phase
and place: `firstBoot 1`, `beforeStart 2`, `afterHealthy 1` and so on.

`seed` is what `firstBoot` was called before. A config that still has it is
refused, with `previews.seed: seed is now firstBoot` or
`longLived.environments[0].seed: seed is now firstBoot`, and the app is
skipped until `main` fixes it.

### Secrets

A secret is a GitHub Actions secret of the app's repo, by its name:
`{ secret: BANKI_PREVIEW_PASSWORD }`. The name is GitHub's: uppercase
letters, digits and `_`, not from a digit, and never starting with
`GITHUB_`. A file name from before secrets came from GitHub, such as
`preview-password`, is refused, saying to use the GitHub secret's name:

```text
previews.firstBoot[0].stdin.secret: "preview-password" isn't a GitHub Actions secret's name: use the name of the app repo's secret, uppercase letters, digits and _, not from a digit
```

The agent's GitHub App can't read a secret's value, so the app's secrets
workflow relays it: it encrypts each secret the config names to the
server's age key into `.dockolin/secrets.lock.yaml`, in a pull request you
merge. The agent reads the lock from `main`, at the commit it read the
config at, and decrypts a value in memory only when a command that names it
runs. A command whose secret isn't in the lock fails its deploy with
`<NAME> isn't in .dockolin/secrets.lock.yaml: run the secrets workflow`. No
app's secret is ever on the server's disk. See
[secrets-workflow.md](secrets-workflow.md): calling the workflow, the lock,
and rotating a secret or the server's key.

## The route

`route.service` and `route.port` are the container and port that Pangolin
routes each Preview's and installation's host to.

With `route.health`, a path such as `/api/health`, each resource the agent
makes also gets a Pangolin health check: the site's Newt asks for that path
on the same container and port, over HTTP, every 30 seconds, waits 5 seconds
for an answer, and takes any 2xx as healthy. Pangolin shows the result on
the resource. It is separate from the agent's own check below, which decides
whether a deploy succeeds.

The agent keeps every resource it owns in line with `route`: on the first
loop after the deploy config changes, and every 10 minutes, it reads each
Preview's and installation's targets, and updates in place any target on the
app's own site that routes to another container or port, or checks its
health otherwise. Its host stays up. So setting, changing or removing
`route.health`, or changing `route.service` or `route.port`, reaches the
resources that already exist too. `route.health` is the record: without it,
the check is off, even one turned on by hand in Pangolin. A target that
can't be read or updated is logged, and keeps routing as it did until a
later loop.

## The health check

After `up`, the agent runs `health.command` inside `health.service`
(`docker compose exec -T`), so it checks the app from within its own network
without the agent joining it. It must exit 0 within 15 tries, a second apart.
With `commit: <field>`, it must also print JSON whose `<field>` is the commit
that was deployed, so a stale container can't pass for a new one.

## Snapshots

Before each deploy of an installation that already has data, the agent stops
its services and takes a Snapshot. If `beforeStart`, `up` or the health check
fails, it restores the Snapshot and the previous images ([ADR-0017](decisions.md)). The last five
Snapshots are kept, whatever the strategy, in `snapshots/` in the data volume.

| Strategy   | Fields                                                                                                                                                                                        | What it does                                                                                                                                                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sqlite`   | `database`: the file at the data volume's root; `user`: the `uid:gid` that owns it (default `1000:1000`)                                                                                      | `VACUUM INTO` `snapshots/<deployment>.db`; a restore copies it back. Uploads and other files stay in place.                                                                                                                         |
| `postgres` | `service`: the template's Postgres service; `database`: the app's database; `role`: the role that owns it (default `postgres`); `user`: the `uid:gid` the service runs as (default `999:999`) | `pg_dump` in custom format to `snapshots/<deployment>.dump`; a restore drops the database, closing its connections, and recreates it from the dump with `pg_restore --create`. The service keeps running while the rest is stopped. |

The Snapshot's files and marks are kept by a one-off container of the agent's
own image, with only the installation's volume mounted, no network and a
read-only root, as `user`. So a restore works whatever the app's new images
do, the ones that just failed included.

### Postgres

The database's own work runs in the template's Postgres service, with
`docker compose exec`, over its local socket. So `pg_dump` and `pg_restore`
are always the database's own version, and the agent never joins the
installation's network. A Snapshot is taken from the database the running
version left, as it is, never recreated from the new template; a restore
runs in the database of the version it rolls back to. The service:

- runs its own image, such as `postgres:17` (13 or later), never a built one;
- mounts the volume `data`, with its database in a directory of it, so the
  dumps sit beside it: with Postgres 18's image, mount `data` at
  `/var/lib/postgresql`; before 18, mount it at `/var/lib/postgresql/data` and
  set `PGDATA: /var/lib/postgresql/data/pgdata`;
- runs as `user`, which owns the volume's files: the official image's
  `postgres` is `999:999` (`70:70` in its Alpine variant). Its entrypoint
  can't switch users with every capability dropped, so set the service's own
  `user` to the same;
- lets `role` connect over the local socket without a password, as the
  official image does;
- has a healthcheck, such as `pg_isready`, so the agent knows when it takes
  connections. A template whose Postgres service has no healthcheck, or
  doesn't mount `data`, is refused.

A Reset drops the database and creates it empty, owned by `role`, before
`beforeStart` and `firstBoot` run. A Postgres major upgrade isn't something a deploy does: the new
major can't start on the old one's data.

```yaml
longLived:
  snapshot:
    strategy: postgres
    service: db
    database: app
    role: app
```

```yaml
services:
  db:
    image: postgres:17
    user: "999:999"
    environment:
      POSTGRES_USER: app
      POSTGRES_DB: app
      POSTGRES_PASSWORD: only-on-the-installation-network
      PGDATA: /var/lib/postgresql/data/pgdata
    volumes:
      - data:/var/lib/postgresql/data
    healthcheck:
      test: [CMD, pg_isready, --username, app, --dbname, app]
      interval: 2s
      retries: 30
    read_only: true
    tmpfs: [/var/run/postgresql, /tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    # Only built services get their limits from the deploy config.
    mem_limit: 256m
    cpus: 0.5
```

### When a restore fails

A failed rollback leaves every service stopped, the database included, so
nothing writes to the data until the Maintainer steps in. Its Deployment says
which part failed: `…, restore failed, stopped` when the Snapshot couldn't be
put back, and `…, rollback failed, stopped` when it was, but the previous
images didn't start on it.

A restore marks itself in the volume, as `snapshots/restoring`, until it
finishes. While that mark is there, the data may be half put back, so every
deploy after it stops at its Snapshot: nothing starts, no Snapshot is pruned,
and its Deployment fails with `an earlier restore didn't finish, stopped`. A
restore also ends any Reset under way, so removing the mark never resumes a
Reset on the data you put back. The
agent never tries the restore again by itself. Once you have checked the data,
or restored a Snapshot by hand, remove the mark, and the next Deployment goes
ahead:

```sh
docker run --rm -v <app>-<environment>-data:/data alpine rm /data/snapshots/restoring
```

## Not yet

- Moving banki onto the shared agent: BAN-115. banki's own agent made
  `banki-previews` and `banki-long-lived` itself, with its own Newts on them,
  and Compose won't take over a network another project made. So the move has
  to hand those networks over to `banki-newts`, along with the Previews and
  installations on them.
