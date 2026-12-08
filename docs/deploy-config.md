# The deploy config

Each app that the agent deploys keeps a deploy config on its `main`:
`.dockolin/deploy.yaml`, with its Compose templates beside it. The agent reads
them on every loop, from `main` only and never from a pull request's branch, so
a pull request can't change how it is deployed, its own Preview included.

This page is the reference for every field and rule. For a first, minimal
config, start with [adding-an-app.md](adding-an-app.md#1-write-the-deploy-config).
For how the app's workflows create its Deployments, see
[deployments.md](deployments.md).

The examples here use an app `shop`, in the repo `you/shop`, at
`shop.example.com`, with two built services, `api` and `web`. A complete,
tested config is in [examples/banki](examples/banki/.dockolin/):
[deploy.yaml](examples/banki/.dockolin/deploy.yaml),
[preview.compose.yaml](examples/banki/.dockolin/preview.compose.yaml) and
[long-lived.compose.yaml](examples/banki/.dockolin/long-lived.compose.yaml).
`example.test.ts`, at the repo's root, renders them the way the agent does
wherever Docker is installed, CI included, so they always pass the rules below. Its names (`banki`, `dkomeza`, `banki.dkomeza.com`) are that
app's own: use yours.

## How the agent reads it

On every loop (every 30 s, see [The loop](how-it-works.md#the-loop)):

1. It lists the repos the GitHub App is installed on
   ([github-app.md](github-app.md)).
2. For each, it asks GitHub where the repo's branch `main` is, using the App's
   installation token for that repo. A repo with no `main`, or no
   `.dockolin/deploy.yaml` on it, isn't an app, and the agent says so once,
   such as for your fork of dockolin itself:

   ```text
   you/dockolin: no .dockolin/deploy.yaml on main, so it isn't an app
   ```

3. It reads `.dockolin/deploy.yaml` at that commit, through the Contents API,
   and checks it (see [The config](#the-config)). It works out the app's name
   and checks that no other repo holds or claims it (see
   [Which apps the agent deploys](#which-apps-the-agent-deploys)).
4. It finds or makes the app's Pangolin sites, and brings up its networks and
   Newts (see
   [Each app's own networks, Newts and secrets](#each-apps-own-networks-newts-and-secrets)).
5. It reads the templates the config names and, when the config names a
   secret, the secrets lock `.dockolin/secrets.lock.yaml`, at the same commit
   as the config, so a loop never mixes two versions. It checks each template
   and renders it once with sample values (see [Templates](#templates)).
6. It looks up the config's `domain` among the Pangolin org's domains.

The config is read again only when `main` moves. The templates are read again
when `main` moves or the app's subnets change. When the config is fine, the
agent logs once per commit:

```text
shop: deploying you/shop by its config at main 1a2b3c4
```

If the config or a template is refused, that app is skipped until `main`
changes, and the agent logs why once. A refused `deploy.yaml` is logged under
the repo's name, and a refused template under the app's:

```text
you/shop: the deploy config at main 1a2b3c4 is refused, so nothing of it is deployed until main fixes it: route: unknown key healthcheck (expected service, port, health)
shop: the deploy config at main 1a2b3c4 is refused, so nothing of you/shop is deployed until main fixes it: .dockolin/preview.compose.yaml: services.web is refused: it publishes a port
```

Nothing of that app is deployed, torn down or marked meanwhile. Its running
containers keep running. Every other app carries on.

When GitHub can't be read, the agent logs that on every loop, and tries again
on the next one, with lines such as:

```text
you/shop: couldn't read its main, so its deploys wait: …
you/shop: couldn't read its deploy config at main 1a2b3c4, so its deploys wait: …
shop: couldn't read its templates at main 1a2b3c4, so its deploys wait: …
```

When the Pangolin org has no domain whose base domain is exactly the config's
`domain`, the app waits, logged once while it lasts. Add the domain in
Pangolin (see
[adding-an-app.md](adding-an-app.md#6-dns-certificates-and-the-domain-in-pangolin)):

```text
shop: the deploy config at main 1a2b3c4 can't be deployed, so nothing of you/shop is: Pangolin has no domain shop.example.com
```

## Which apps the agent deploys

The apps are the repos the agent's GitHub App is installed on, with a deploy
config on their `main`. The App is private ("Only on this account"), so only
the App's owner can install it on a repo: its installation is as safe a list
as a file on the server, and there is nothing to write on the server, nor any
restart. See [adding-an-app.md](adding-an-app.md) for adding an app, and
[Removing an app](adding-an-app.md#removing-an-app) for removing one.

If the agent can't list the installation's repos, it logs why, keeps the last
list it had, and tears nothing down.

### The app's name

The app's name is its config's `name`, or else its repo's name, lowercased:
`you/shop` is `shop`, with no `name` needed. A name is 1 to 30 lowercase
letters and digits, starting with a letter, with no hyphen. A repo whose name
isn't one, such as `you/my-shop`, needs `name` in its config, or its config is
refused:

```text
the repo's name "my-shop" isn't an app's name (1 to 30 lowercase letters and digits, from a letter, with no hyphen): set name in .dockolin/deploy.yaml
```

No app may be named `dockolin`, from its config or its repo: that is the
agent's own name, which its Compose project and its volume `dockolin-src`
start with.

Every name of the app's objects starts with it: `shop-pr-5`, `shop-edge`,
`shop-edge-data`, `shop-previews`, the label `shop.preview.sha`, its two
Pangolin sites, `shop-previews` and `shop-long-lived`, and its Newts' settings,
`newts/shop-previews.env`. It has no hyphen, so one app's `<name>-` prefix is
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
shop: nothing of someone/shop is deployed while you/shop holds the name shop
shop: nothing of you/shop is deployed while someone/shop claims the name shop too
shop: nothing of you/shop is deployed while someone/store's domain example.com overlaps its domain shop.example.com
```

Nothing else remembers who had a name. A repo that changes its app's name
waits until the old name's app is torn down: see
[Renaming a repo, or an app](adding-an-app.md#renaming-a-repo-or-an-app).

An app's networks' subnets and its Pangolin sites aren't set anywhere: the
agent picks the subnets (see [Each app's subnets](#each-apps-subnets)) and
makes the sites (see [Each app's Pangolin sites](#each-apps-pangolin-sites)).

## Each app's own networks, Newts and secrets

Two apps on one server never reach each other's containers. Each app has its
own of everything:

| What                   | Its name                                                 | What it is                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Its Previews network   | `<app>-previews`                                         | Internal, on a `/26` of its own. Each Preview's routed container joins it, and the app's Previews Newt is on it at `.2`.                                                                 |
| Its long-lived network | `<app>-long-lived`                                       | Internal, on a `/28` of its own. Each installation's routed container joins it, and the app's long-lived Newt is on it at `.2`.                                                          |
| Its Newts              | the project `<app>-newts`                                | One Newt for its Previews site and one for its long-lived site, each on its network and a network of their own to reach Pangolin.                                                        |
| Its secrets            | `.dockolin/secrets.lock.yaml`, on its `main`             | Its GitHub Actions secrets, encrypted to the server's key, bound to its repo: see [Secrets](#secrets).                                                                                   |
| Its Pangolin sites     | `<app>-previews`, `<app>-long-lived`                     | Newt sites, by niceId and name. The agent makes them: see [Each app's Pangolin sites](#each-apps-pangolin-sites).                                                                        |
| Its Newts' settings    | `newts/<app>-previews.env`, `newts/<app>-long-lived.env` | In the [secrets directory](server-setup.md#the-secrets-directory): each Newt's `PANGOLIN_ENDPOINT`, `NEWT_ID` and `NEWT_SECRET`, written by the agent. No lifecycle phase can read them. |

The agent keeps each app's `<app>-newts` project up itself, on every loop,
before it reads the app's templates, once it has found or made the app's
sites. It is rendered from the app's name and repo and the subnets the agent
picked for it, never from the app's repo's files. Its Newts carry the labels
`dockolin.app`, `dockolin.repo-id` (the repo's numeric ID on GitHub, the key)
and `dockolin.repo` (its full name, for people): they are how the agent finds
an app whose repo has left the installation, even after a restart, so don't
remove them by hand. If the project can't be brought up, the agent logs why
once and that app's deploys wait:

```text
shop: couldn't bring up its networks and Newts, so its deploys wait: …
```

A Newt is recreated when its settings change, so a re-keyed site's new secret
takes effect on the same loop.

### Each app's Pangolin sites

Each app has two Newt sites in Pangolin, `<app>-previews` for its Previews and
`<app>-long-lived` for its long-lived installations, each served by one of its
Newts. The agent makes them through Pangolin's Integration API, with the org
API key from `bootstrap` (see
[The API key's permissions](server-setup.md#the-api-keys-permissions)). The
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
Pangolin or a file fails, the agent logs why once and that app's deploys wait:

```text
shop: couldn't find or make its Pangolin sites, so its deploys wait: the Pangolin site shop-previews has no Newt: delete it, and the agent makes it again
```

On these sites, the agent makes a resource for each Preview and each
long-lived installation (see [The route](#the-route)). Of the org's sites, it
touches only its apps' own, by their niceIds.

Docker hands out addresses on each network from its upper half only (on a
`/26` such as `172.31.255.192/26`, from `172.31.255.224/27`), so no container
that starts before its Newt after a reboot can take the Newt's `.2` and become
the proxy every routed container trusts. A template gets that address as
`DOCKOLIN_PROXY` (see [Templates](#templates)).

### Each app's subnets

The agent picks each app's two subnets itself. The range `172.31.0.0/16` is
kept for apps' networks: use it for nothing else on the server.

**Keep Docker's own networks out of it.** Docker's default address pools end
with `172.31.0.0/16`: every network made without a subnet, such as each
Preview's `<project>_default`, takes the next free `/16` of
`172.17.0.0/16` to `172.31.0.0/16`, then `/20`s of `192.168.0.0/16`. Once a
server has handed out `172.17` to `172.30`, the next such network takes
`172.31.0.0/16` whole, and from then on no app's new network has a block. So,
before the first app, give Docker pools without it in
`/etc/docker/daemon.json`, and restart Docker: see
[Docker's address pools](server-setup.md#2-dockers-address-pools). The pools
apply only to networks made after the restart: a network already in the range
keeps its subnet until it is removed.

When no block is free, the app waits, and the agent's log line names what
holds the range:

```text
shop: couldn't bring up its networks and Newts, so its deploys wait: no /26 is free in 172.31.0.0/16 for shop-previews: blog-pr-12_default holds 172.31.0.0/16, though the range is kept for apps' networks (docs/deploy-config.md#each-apps-subnets)
```

- **The sizes.** Each app gets a `/26` (64 addresses) for `<app>-previews` and
  a `/28` (16 addresses) for `<app>-long-lived`. Its Newt sits at the block's
  `.2`, and Docker hands out only the upper half, taking its first address
  for the gateway and leaving out its last, the broadcast. That leaves room
  for 30 routed containers of its Previews and 6 of its installations.
- **Picking a block.** For a network that doesn't exist yet, the agent takes
  the highest free block of that size in the range: the first app on a server
  gets `172.31.255.192/26` and `172.31.255.176/28`. A block that overlaps the
  subnet of any Docker network on the server is skipped, and so is one already
  picked for another app in the same loop. Host routes aren't checked.
- **The networks are the record.** There is no state file. `<app>-newts`
  creates the two networks, and from then on the agent reads each one's subnet
  back from Docker and renders it unchanged, so an app keeps its subnets
  across restarts. A network that already has another size, such as a `/24`,
  keeps it. Only a missing network gets a new block: remove one, and the next
  loop makes it again, maybe on another block.
- **A config must fit.** The agent refuses a deploy config whose Previews or
  installations don't fit the app's networks. `previews.pr.cap` plus
  `previews.slug.cap`, times the number of the Preview template's services
  that join `<app>-previews`, must fit the Previews network. The number of
  `longLived.environments`, times the number of the long-lived template's
  services that join `<app>-long-lived`, must fit the long-lived one. With one
  routed service per template, that is at most 30 Previews and 6
  installations. The refusal names the limit:

```text
shop: the deploy config at main 1a2b3c4 is refused, so nothing of you/shop is deployed until main fixes it: shop-previews, on 172.31.255.192/26, has room for 30 containers, but its Previews (pr.cap 10 + slug.cap 10, 2 services on it each) need 40
```

The agent logs a line when it makes a network on a new block:

```text
shop: made shop-previews on 172.31.255.192/26, a block of its own
```

To see an app's subnets, inspect its networks:

```sh
docker network inspect shop-previews shop-long-lived --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{.IPRange}}{{end}}'
```

What keeps the apps apart:

- A Preview template may join one external network, `<app>-previews`, and a
  long-lived template only `<app>-long-lived`. Any other is refused: another
  app's network, the app's own of the other kind, or the agent's.
- Both of the app's networks are internal. A Preview's own network is
  internal too when its template says so (`internal: true`, as in the example
  below), and then a Preview has no way out, to another app or anywhere else.
  The agent doesn't require it.
- Pangolin routes to a container by name, through the Newt of the site the
  resource is on. The agent makes an app's Previews' resources only on the
  app's own Previews site, whose Newt is only on the app's Previews network,
  and its installations' only on its own long-lived site, whose Newt is only
  on its long-lived network.
- The agent joins none of them: it runs `docker compose exec` instead.
- An app's lifecycle phases get only the secrets of its own secrets lock,
  each bound to its repo's ID, never the agent's own secrets nor a Newt's.

`agent/isolation.test.ts` starts two apps' networks, Newts, Previews and
installations, the way the agent does, and checks that a Preview of either
can't reach any container of the other's, by address or by name.

## The config

`.dockolin/deploy.yaml` is YAML. Unknown keys are refused anywhere in the file,
so a typo fails loudly; the agent never ignores one. YAML anchors work, so
commands shared between pools can be written once.

Here is a config with every section, for an app with Previews and two
long-lived installations:

```yaml
# name: shop            # only when the repo's name isn't the app's name
domain: shop.example.com

services:
  api:
    image: ghcr.io/you/shop-api
  web:
    image: ghcr.io/you/shop-web

route:
  service: web
  port: 8080
  health: /api/health

health:
  service: web
  command: [wget, -qO-, http://localhost:8080/api/health]
  commit: commit

previews:
  beforeStart: &migrate
    - name: migrate
      service: api
      command: [shop, migrate]
  firstBoot:
    - name: seed
      service: api
      command: [shop, seed, --admin-password-stdin]
      stdin: { secret: SHOP_PREVIEW_PASSWORD }
  pr:
    environment: preview
    cap: 5
    idleDays: 7
    resources:
      api: { memory: 256m, cpus: 1 }
      web: { memory: 128m, cpus: 0.5 }
  slug:
    environment: slug-preview
    cap: 5
    reserved: [docs]
    resources:
      api: { memory: 128m, cpus: 0.5 }
      web: { memory: 64m, cpus: 0.25 }

longLived:
  snapshot:
    strategy: sqlite
    database: shop.db
    user: "1000:1000"
  resources:
    api: { memory: 512m, cpus: 1 }
    web: { memory: 128m, cpus: 0.5 }
  environments:
    - name: edge
      host: edge.shop.example.com
      resettable: true
      beforeStart: *migrate
      firstBoot:
        - name: seed
          service: api
          command: [shop, seed, --admin-password-stdin]
          stdin: { secret: SHOP_EDGE_PASSWORD }
      variables:
        RELEASE: "false"
    - name: production
      host: shop.example.com
      beforeStart: *migrate
      variables:
        RELEASE: "true"
```

The top level:

| Field       | Type    | Required          | What it says                                                                                                                                                                                                                                   |
| ----------- | ------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`      | string  | no                | The app's name, when it isn't its repo's: see [The app's name](#the-apps-name).                                                                                                                                                                |
| `domain`    | string  | yes               | Previews live at `pr-<N>.<domain>` and `<slug>.<domain>`, and installations at the domain or one name under it. Lowercase, at most 200 characters, ending in a letters-only top-level label. It must be a domain of the Pangolin org, exactly. |
| `services`  | mapping | yes, at least one | The images CI builds, one per service: see below.                                                                                                                                                                                              |
| `route`     | mapping | yes               | `{ service, port, health? }`: see [The route](#the-route).                                                                                                                                                                                     |
| `health`    | mapping | yes               | `{ service, command, commit? }`: see [The health check](#the-health-check).                                                                                                                                                                    |
| `previews`  | mapping | one of these two  | The Preview pools: see [`previews`](#previews).                                                                                                                                                                                                |
| `longLived` | mapping | or both           | The long-lived installations: see [`longLived`](#longlived).                                                                                                                                                                                   |

`services` maps each built service's name to `{ image: ghcr.io/<owner>/<name> }`.

- A service's name is a lowercase letter, then up to 30 lowercase letters,
  digits, `-` and `_`. The same rule holds wherever the config names a
  service.
- The image must be on GHCR, with a lowercase owner and no tag or digest, such
  as `ghcr.io/you/shop-web`. Another registry is refused. The packages may
  be private only when the server has a GHCR token that can read them (see
  [Private images](server-setup.md#private-images)).
- The agent picks each image's tag or digest itself: `pr-<N>-<sha>` for a PR
  Preview, `slug-<slug>-<sha>` for a Slug Preview, each with the full commit
  SHA, and the digests in a long-lived Deployment's payload. See
  [deployments.md](deployments.md).
- Each template must define every built service, and must not set its
  `image`. A service that isn't built, such as a database, isn't listed here:
  it names its own image in the template, from any registry.

The services the config names must be in the templates they run in:

- the Preview template must have `route.service`, `health.service` and every
  service that `previews`' phases run in;
- the long-lived template must have `health.service`, the `postgres`
  Snapshot's `service`, and every service that an environment's phases run in.
  The installations' resources route to `route.service` too, so define it
  there as well.

A missing one is refused:
`.dockolin/preview.compose.yaml: no service web, which the deploy config names`.

Every GitHub Deployments environment the config names, `previews.pr.environment`,
`previews.slug.environment` and each long-lived environment's `name`, must be
used once only: `the environment preview is used twice: each pool needs its own`.

### `previews`

| Field          | Required | What it says                                                                                                            |
| -------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `template`     | no       | The Preview template's path in the repo. Default `.dockolin/preview.compose.yaml`. A plain relative path, with no `..`. |
| `beforeStart`  | no       | Commands run on every deploy of a Preview, before it starts: see [Lifecycle phases](#lifecycle-phases).                 |
| `firstBoot`    | no       | Commands run on every deploy of a Preview, after `beforeStart`, since each deploy is fresh.                             |
| `afterHealthy` | no       | Commands run once a Preview is healthy and routed.                                                                      |
| `pr`           | one of   | PR Previews, one for each open pull request: see below.                                                                 |
| `slug`         | the two  | Slug Previews, which the app's own workflow dispatches ([ADR-0011](decisions.md)): see below.                           |

The phases are shared by both pools. They can't sit at the top level, nor
directly under `longLived`.

`pr`:

| Field         | Type    | Required | What it says                                                                                                                                                                     |
| ------------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment` | string  | yes      | The GitHub Deployments environment, such as `preview`: a letter or digit, then up to 63 letters, digits, `.`, `_` and `-`. The agent creates the PR Previews' Deployments in it. |
| `cap`         | integer | yes      | How many PR Previews run at once, at least 1. A deploy into a full pool evicts the Preview whose last deploy is oldest.                                                          |
| `idleDays`    | number  | yes      | A PR Preview is removed this many days after its last deploy, whatever its state. Decimals are allowed: `0.01` is about 15 minutes. A push brings it back.                       |
| `resources`   | mapping | no       | Each built service's limits in this pool: see below.                                                                                                                             |

`slug`:

| Field         | Type    | Required | What it says                                                                                                                                                                         |
| ------------- | ------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `environment` | string  | yes      | The GitHub Deployments environment the app's workflow creates Slug Deployments in, such as `slug-preview`. Every Deployment in it is taken for a Slug's, so use it for nothing else. |
| `cap`         | integer | yes      | How many Slug Previews run at once, at least 1. Eviction works as for `pr`.                                                                                                          |
| `reserved`    | list    | no       | Names no Slug may take, each a lowercase host name label, on top of the agent's own list.                                                                                            |
| `resources`   | mapping | no       | Each built service's limits in this pool: see below.                                                                                                                                 |

A Slug may never be one of the agent's own reserved names (`www`, `api`, `app`,
`admin`, `auth`, `mail`, `status`, `preview`, `previews`, `edge`, `prod`,
`production`, `staging`), the app's own name, the first label of a long-lived
installation's host (`edge` for `edge.shop.example.com`), or a name in
`reserved`. Only names can be added. The Slug's own shape, the Deployment's
payload and its time to live are in [Slug Previews](deployments.md#slug-previews).
PR Previews' Deployments, and which pull requests get one, are in
[PR Previews](deployments.md#pr-previews).

`resources`, here and under `longLived`, maps a built service to its limits:
`<service>: { memory: 128m, cpus: 0.5 }`. Both fields are required.

- `memory` is a whole number of `m` or `g`, at least `6m`, Docker's least.
- `cpus` is a positive number, such as `0.5` or `2`, written as a number or a
  string.
- Only built services may be listed: another name is refused, with
  `previews.pr.resources.db: db isn't one of the services (api, web)`.
- These limits replace a built service's `mem_limit` and `cpus` in the
  template. A service with no limit from either is refused (see
  [Templates](#templates)).

### `longLived`

| Field          | Required | What it says                                                                                                  |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `template`     | no       | The long-lived template's path in the repo. Default `.dockolin/long-lived.compose.yaml`.                      |
| `snapshot`     | yes      | `{ strategy: sqlite, … }` or `{ strategy: postgres, … }`: see [Snapshots](#snapshots).                        |
| `resources`    | no       | Each built service's limits, as for a Preview pool. The same for every installation.                          |
| `environments` | yes      | The installations, at least one, in deploy order: when two have a deploy waiting, the first one's goes first. |

Each environment:

| Field          | Type    | Required | What it says                                                                                                                                                                                                                                                          |
| -------------- | ------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`         | string  | yes      | The GitHub Deployments environment, and the installation's name: project `<app>-<name>`, volume `<app>-<name>-data`. 2 to 32 lowercase letters, digits and `-`, from a letter, not ending in `-`. Not `newts`, nor starting `pr-` or `slug-`.                         |
| `host`         | string  | yes      | The app's domain, or one name under it, such as `edge.shop.example.com`. Not starting `pr-`. No two environments share one.                                                                                                                                           |
| `resettable`   | boolean | no       | Whether a Deployment with `reset: true` in its payload clears the database and runs `firstBoot` again. Default `false`. Needs a `firstBoot`: a `beforeStart` alone doesn't count.                                                                                     |
| `firstBoot`    | list    | no       | Commands run on its first boot, and after a Reset clears its database: see [Lifecycle phases](#lifecycle-phases). Without one, an installation such as Production starts empty.                                                                                       |
| `beforeStart`  | list    | no       | Commands run on every deploy, before it starts, such as migrations.                                                                                                                                                                                                   |
| `afterHealthy` | list    | no       | Commands run once its health check passes, such as warming a cache.                                                                                                                                                                                                   |
| `variables`    | mapping | no       | Interpolation variables for its template, such as `RELEASE: "true"`. Names are an uppercase letter, then up to 63 uppercase letters, digits and `_`. Values are strings, numbers or `true`/`false`, all turned into strings, so quote one whose form matters (`1.0`). |

None of the agent's, Compose's or Docker's own names may be a variable: none
starting `DOCKOLIN_`, `COMPOSE_`, `DOCKER_`, `BUILDKIT_`, `BUILDX_` or `XDG_`,
and not `PATH`, `HOME`, `TMPDIR`, `USER`, `SHELL` or `PWD`. Variables reach
only the long-lived template, never the Preview one.

An installation deploys when the app creates a Deployment in its environment,
whose payload carries the images by digest, `{ sha, <service>: <digest>, … }`.
The format, a complete example workflow and the Reset are in
[Long-lived installations](deployments.md#long-lived-installations). Every
deploy and rollback uses the template, resources, variables and phases of
`main`'s current config, whatever commit the Deployment deploys, and changing
the config doesn't redeploy an installation: only a new Deployment does.

## Templates

A template is plain Compose: services, networks, volumes and `x-`
extensions, and nothing else at the top level (not even `version`). It holds
only what is the app's own: each service's environment, networks, volumes,
tmpfs, `depends_on`, `restart`, `pids_limit`, and its hardening.

The agent sets the rest itself, after it renders the template:

- **Each built service's image**, pinned by digest:
  `ghcr.io/<owner>/<name>@sha256:…`. A built service's `image` in the template
  is refused. Any other service, such as a database, names its own image.
- **The labels** it finds the project by, on every service and on every network
  and volume the project makes: `<app>.preview.{pr,slug,sha,deployed-at}` and
  `<app>.preview.<service>-digest` for a Preview, and
  `<app>.long-lived.{environment,sha,deployed-at}` and
  `<app>.long-lived.<service>-digest` for an installation. Its labels win over
  any of the template's.
- **The memory and CPU limits** of each built service, from the pool's or
  `longLived`'s `resources`. A service that isn't built sets its own, as
  `mem_limit` and `cpus` in the template. A service missing either is refused:
  `services.db has no memory or CPU limit: set mem_limit and cpus in the template, or its resources in the deploy config`.
- **A long-lived installation's data volume**: the template must define a
  volume named `data`, and the agent makes it the external volume
  `<app>-<environment>-data`, which it creates on the first boot. No `down` can
  remove it.

A Preview's volumes are its project's own, and every deploy of a Preview
starts with `docker compose down --volumes`, so a Preview's data never carries
over from one deploy to the next. Only an installation's `data` volume keeps
its data across deploys.

The agent restarts nothing by itself: give an installation's services
`restart: unless-stopped`, so they come back after the server reboots (see
[operations.md](operations.md#restarting-rebooting-and-docker-upgrades)).

A template may use these variables:

| Variable                      | Preview template                     | Long-lived template      |
| ----------------------------- | ------------------------------------ | ------------------------ |
| `DOCKOLIN_HOST`               | `pr-<N>.<domain>`, `<slug>.<domain>` | the environment's `host` |
| `DOCKOLIN_SHA`                | the full commit it runs              | the full commit it runs  |
| `DOCKOLIN_DEPLOYED_AT`        | when this deploy started (ISO 8601)  | the same                 |
| `DOCKOLIN_PROXY`              | its Previews Newt's address          | its long-lived Newt's    |
| `DOCKOLIN_POOL`               | `pr` or `slug`                       |                          |
| `DOCKOLIN_KEY`                | the PR number, or the Slug           |                          |
| `DOCKOLIN_ENVIRONMENT`        |                                      | the environment's `name` |
| the environment's `variables` |                                      | as the config sets them  |

The agent's own environment never reaches a template: Compose renders it with
only these, plus `PATH`, `HOME` and `DOCKER_HOST`. Compose renders any other
variable as empty, with a warning. Write `${DOCKOLIN_HOST:?}` rather than
`${DOCKOLIN_HOST}`, so a missing variable fails when the config is read.

The agent renders each template when it reads the config, once for each pool
and installation, with sample values (PR `1`, the Slug `sample`, a commit of
zeros), so a template that Compose refuses, or that breaks a rule below, stops
the app at once rather than failing its first deploy. A refusal from Compose
itself reads `.dockolin/preview.compose.yaml: docker compose config failed: <its last line>`.
To see what a deploy actually ran, look at its rendered file, kept for an hour
under `/tmp/dockolin` in the agent's container (see
[Inspecting what runs](operations.md#inspecting-what-runs)).

A Preview template for `shop`, where only `web` is routed:

```yaml
services:
  api:
    restart: unless-stopped
    environment:
      ORIGIN: https://${DOCKOLIN_HOST:?}
    networks: [default]
    volumes:
      - shop-data:/data
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]

  web:
    restart: unless-stopped
    environment:
      ORIGIN: https://${DOCKOLIN_HOST:?}
      TRUSTED_PROXIES: ${DOCKOLIN_PROXY:?}
    networks: [default, shop-previews]
    depends_on: [api]
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]

networks:
  # api and web only, with no way out.
  default:
    internal: true
  shop-previews:
    external: true

volumes:
  shop-data: {}
```

The long-lived template is the same shape, with `shop-long-lived` in place of
`shop-previews`, a volume named `data`, and usually a `default` network that
isn't internal, so the installation reaches the internet.

### The rules a template keeps

The agent runs as root against the host's Docker, and it renders the template
in its own container. So a template is refused, and its app stops, when it
breaks any of these rules.

Before rendering, the agent refuses anything that would make Compose read a
file in the agent's container, or that would reach outside the project:

- any top-level key but `services`, `networks`, `volumes` and `x-…`: so no
  `version`, `name`, `include`, `secrets` or `configs`;
- on a service: `build`, `env_file`, `label_file`, `extends`, `secrets`,
  `configs`, `container_name`, `volumes_from`, `privileged`, `cap_add`,
  `devices`, `device_cgroup_rules`, `network_mode`, `pid`, `ipc`, `uts`,
  `userns_mode`, `cgroup`, `cgroup_parent` and `ports`;
- a service that isn't built and has no `image`, and a built one that has one;
- a volume with a `name`, a `driver`, `driver_opts` or `external`. Any of these
  could reach another project's data or a host path;
- a network of the project's own with a `name`, a `driver` or `driver_opts`.

After rendering, it refuses every service that doesn't keep this hardening:

- no published port: Pangolin routes to the container by name;
- `read_only: true`;
- `security_opt` with `no-new-privileges:true` (or `no-new-privileges`), and
  nothing that turns a confinement off (any option with `unconfined`, or
  `label=disable`);
- `cap_drop: [ALL]`, and no `cap_add`;
- no mount but the project's own volumes and tmpfs. Even a relative path
  renders as a bind mount of the agent's files, so it is refused;
- one container per service: no `deploy.replicas` or `scale` above 1. The
  agent routes to, snapshots and runs commands in `<service>-1` only, and each
  app's networks have room for one container per service (see
  [Each app's subnets](#each-apps-subnets));
- no external network but its app's own of its kind: `<app>-previews` for a
  Preview template, `<app>-long-lived` for a long-lived one, by its key or its
  `name`. See
  [Each app's own networks, Newts and secrets](#each-apps-own-networks-newts-and-secrets).

Each refusal names the file, the service and the rule, such as
`.dockolin/long-lived.compose.yaml: services.web is refused: it needs read_only: true`.

## Lifecycle phases

An app runs its own commands at three points of a deploy, its lifecycle
phases. Each sits under `previews`, for both Preview pools, and under each
long-lived environment. Each is a list of commands, run in order, each in a
one-off container of its service (`docker compose run --rm -T <service> …`),
on the deploy's new images, with a 120 s timeout. A phase stops at its first
failing command.

| Phase          | When it runs                                                                      | What its failure does                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `beforeStart`  | On every deploy, before `up`: migrations, say.                                    | Fails the deploy, with `<name> exited <code>` or `<name> timed out`: a Preview is stopped, a first boot is removed, an upgrade rolls back.       |
| `firstBoot`    | On a fresh database, after `beforeStart`: a Preview's, a first boot's, a Reset's. | Fails the deploy, the same way.                                                                                                                  |
| `afterHealthy` | Once the health check passes: warming a cache or notifying, say.                  | Only logs. The Deployment stays `success`, its description noting it: `deployed 1a2b3c4, warm exited 1`. The phase's later commands are skipped. |

Each command:

| Field     | Required | What it says                                                                                                                                                                    |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | no       | What its failure is called: a lowercase letter, then up to 30 lowercase letters, digits, spaces and `-`. Default its phase and place: `firstBoot 1`, `beforeStart 2` and so on. |
| `service` | yes      | The service it runs in, which the template must have.                                                                                                                           |
| `command` | yes      | The command and its arguments, a non-empty list. Each is a string or `{ secret: NAME }`. Quote numbers: `[sleep, "5"]`, since a bare `5` is refused.                            |
| `stdin`   | no       | `{ secret: NAME }`, written to the command's stdin.                                                                                                                             |
| `env`     | no       | Environment variables of the command's container, each `VARIABLE: { secret: NAME }`. A variable is uppercase letters, digits and `_`, and none of Compose's or Docker's own.    |

```yaml
previews:
  beforeStart: &migrate
    - name: migrate
      service: api
      command: [shop, migrate]
  firstBoot:
    - name: seed
      service: api
      command: [shop, seed, --admin-password-stdin]
      stdin: { secret: SHOP_PREVIEW_PASSWORD }
    - name: notify
      service: api
      command: [shop, notify]
      env:
        SMTP_PASSWORD: { secret: SHOP_SMTP_PASSWORD }
longLived:
  environments:
    - name: edge
      beforeStart: *migrate
```

Commands shared between environments repeat, or use a YAML anchor, as
`&migrate` and `*migrate` above.

Each command runs in a container named
`<project>-<phase>-<place>-<deploy's start>`, such as
`shop-edge-beforestart-1-1792497600000`. A command that times out leaves that
container running, so the agent removes it at once. A failed installation
deploy also removes every one-off container of its project before it stops,
restores or removes anything, so none writes on under a restored Snapshot; a
failed Preview's go when it is stopped.

`beforeStart` always runs before `firstBoot`, so the schema exists before
`firstBoot` writes to it. The order of each deploy:

- **A Preview**: down (the previous Preview, with its volumes), pull,
  `beforeStart`, `firstBoot`, up, health, route, `afterHealthy`. Every Preview
  deploy is fresh, so `firstBoot` runs on every one.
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

`seed` is what `firstBoot` was called before. A config that still has it is
refused, with `previews.seed: seed is now firstBoot` or
`longLived.environments[0].seed: seed is now firstBoot`.

### Secrets

A secret is a GitHub Actions secret of the app's repo, by its name:
`{ secret: SHOP_PREVIEW_PASSWORD }`. It may stand for an argument of
`command`, be `stdin`, or be a variable of `env`, in a lifecycle phase only:
`health.command` takes plain strings. The name is GitHub's: uppercase letters, digits and `_`, not
from a digit, and never starting with `GITHUB_`. Any other is refused, such as
a file name from before secrets came from GitHub:

```text
previews.firstBoot[0].stdin.secret: "preview-password" isn't a GitHub Actions secret's name: use the name of the app repo's secret, uppercase letters, digits and _, not from a digit
```

The agent's GitHub App can't read a secret's value, so the app's secrets
workflow relays it: it encrypts each secret the config names to the server's
age key into `.dockolin/secrets.lock.yaml`, in a pull request you merge. The
agent reads the lock from `main`, at the commit it read the config at, and
decrypts a value in memory only when a command that names it runs. A secret in
`stdin` goes nowhere else. A secret in `env` is named in `docker compose run`'s
arguments as a bare `-e VARIABLE`, and its value goes only into the
environment of that `docker compose`, which sets it in the one-off container:
the command, and `docker inspect` of its container while it runs, see it, but
`ps` on the server never does. Put real secrets in `stdin` or `env`, never in
`command`, which shows in `docker inspect` and `ps`.

An `env` variable may not be one that would steer Compose or Docker while the
agent runs the command: `DOCKER_…`, `COMPOSE_…`, `BUILDKIT_…`, `BUILDX_…`,
`XDG_…`, `DOCKOLIN_…`, `PATH`, `HOME`, `TMPDIR`, `USER`, `SHELL` or `PWD`:

```text
previews.firstBoot[0].env.DOCKER_HOST: a variable is uppercase letters, digits and _, and none of the agent's, Compose's or Docker's own (DOCKOLIN_…, COMPOSE_…, DOCKER_…, PATH, HOME…)
```

When the lock is missing, refused or lacks a secret the config names, the
agent logs it when it reads the config, and only the deploys whose commands
need a secret fail:

```text
shop: .dockolin/secrets.lock.yaml at main 1a2b3c4 lacks SHOP_EDGE_PASSWORD, which its config names: run the secrets workflow
```

Such a deploy fails with
`seed: SHOP_EDGE_PASSWORD isn't in .dockolin/secrets.lock.yaml: run the secrets workflow`.
No app's secret is ever on the server's disk. See
[secrets-workflow.md](secrets-workflow.md): calling the workflow, the lock,
and rotating a secret or the server's key.

## The route

`route` says where Pangolin sends each Preview's and installation's host:

| Field     | Required | What it says                                                                                             |
| --------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `service` | yes      | The service whose container Pangolin routes to.                                                          |
| `port`    | yes      | Its port, a whole number from 1 to 65535, written as a number, not a string.                             |
| `health`  | no       | A URL path for Pangolin's health check, such as `/api/health`: from `/`, printable ASCII with no spaces. |

The agent makes one Pangolin resource for each Preview and each installation,
over HTTP, with SSO off, so the app's own sign-in is the only gate. Anyone
with a Preview's URL can reach it: keep that in mind for what `firstBoot` puts
in a Preview.

| Resource          | Name, host                                      | Site               | Target                                         |
| ----------------- | ----------------------------------------------- | ------------------ | ---------------------------------------------- |
| A PR Preview's    | `<app>-pr-<N>`, `pr-<N>.<domain>`               | `<app>-previews`   | `<app>-pr-<N>-<route.service>-1:<route.port>`  |
| A Slug Preview's  | `<app>-slug-<slug>`, `<slug>.<domain>`          | `<app>-previews`   | `<app>-slug-<slug>-<route.service>-1:<port>`   |
| An installation's | `<app>-<environment>`, the environment's `host` | `<app>-long-lived` | `<app>-<environment>-<route.service>-1:<port>` |

A Preview's resource is made once the Preview is healthy, and removed with
it. When Pangolin doesn't answer or answers with a 5xx, the agent tries again
over about five minutes before it fails the deploy.

An installation's resource is made on every loop it is missing, whether or not
the installation runs yet. It is never deleted when an environment leaves the
config: only the app's teardown removes it, so remove it by hand in Pangolin
if you drop an environment.

A resource at the host is the agent's when it is on the app's own site of that
kind. The agent never touches another: a host held by a resource it doesn't
own fails a Preview's deploy with `Pangolin: host taken`, and makes an
installation wait, untouched, logged once while it lasts:

```text
shop-edge: edge.shop.example.com is held by the Pangolin resource edge (12), which the agent doesn't own, so the installation waits
```

Delete that resource in Pangolin, and the next loop makes the agent's.

With `route.health`, each resource also gets a Pangolin health check: the
site's Newt asks for that path on the same container and port, over HTTP,
every 30 seconds, waits 5 seconds for an answer, and takes any 2xx as healthy.
Pangolin shows the result on the resource. It is separate from the agent's own
check below, which decides whether a deploy succeeds.

The agent keeps every resource it owns in line with `route`: on the first loop
after the app's `main` moves, and on every 20th loop (about every 10 minutes),
it reads each Preview's and installation's targets, and updates in place any
target on the app's own site that routes to another container or port, or
checks its health otherwise. Its host stays up. So setting, changing or
removing `route.health`, or changing `route.service` or `route.port`, reaches
the resources that already exist too. `route.health` is the record: without
it, the check is off, even one turned on by hand in Pangolin. This needs the
API key's `listTargets` and `updateTarget` (see
[The API key's permissions](server-setup.md#the-api-keys-permissions)). Each
update is logged:

```text
shop-edge: updated its Pangolin target to shop-edge-web-1:8080, checking /api/health
```

A target that can't be read or updated is logged, and keeps routing as it did
until a later loop tries again:

```text
shop-pr-5: couldn't update its Pangolin resource's target, so it routes as before: …
```

## The health check

After `up`, the agent runs `health.command` inside the running
`health.service` container (`docker compose exec -T`), so it checks the app
from within its own network without the agent joining it.

| Field     | Required | What it says                                                                                                           |
| --------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `service` | yes      | The service it runs in, which every template must have.                                                                |
| `command` | yes      | The command and its arguments, a non-empty list of strings. No secrets.                                                |
| `commit`  | no       | A JSON field name. The command must then print JSON whose field of that name is the full commit SHA that was deployed. |

The command must exit 0 within 15 tries, a second apart, each try with a 30 s
timeout. So an app has about 15 seconds after `up` to answer. With `commit`,
the output's field must equal the deployed commit exactly, so a stale
container can't pass for a new one. The deploy fails with one of:

- `health check failed (exited <code>)`;
- `health check timed out`;
- `health reports wrong commit <sha7>`, or `health reports wrong commit (none)`
  when the output isn't JSON with that field.

The template's own `healthcheck`s count too: `up` waits up to 60 s for every
service to run and be healthy, and fails the deploy with
`<service> not running after 60 s`, `<service> not healthy after 60 s` or
`not up after 60 s` otherwise.

## Snapshots

Before each deploy of an installation that already has data, the agent stops
its services and takes a Snapshot of its database. If anything after that
fails, `beforeStart`, `up` or the health check say, it restores the Snapshot
and starts the previous images on it ([ADR-0017](decisions.md)). If the pull
or the stop fails, before any Snapshot, it starts the previous images again
on the data as it is.

Snapshots live in `snapshots/` in the data volume, each named by the
Deployment it was taken for: `snapshots/<deployment ID>.db` or `.dump`. A
retry of the same Deployment keeps the Snapshot its first try took. After each
successful deploy, the five newest Snapshots, by Deployment ID, are kept and
the rest removed. A failed deploy removes none.

`snapshot` picks the strategy:

| Strategy   | Fields                                                                                                                                                                                          | What it does                                                                                                                                                                                                                |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sqlite`   | `database`: the file at the data volume's root, such as `shop.db`; `user`: the `uid:gid` that owns the volume's files (default `"1000:1000"`)                                                   | `VACUUM INTO` `snapshots/<id>.db`; a restore copies it back and removes the old `-wal` and `-shm` files.                                                                                                                    |
| `postgres` | `service`: the template's Postgres service; `database`: the app's database; `role`: the role that owns it (default `postgres`); `user`: the `uid:gid` the service runs as (default `"999:999"`) | `pg_dump` in custom format to `snapshots/<id>.dump`; a restore drops the database, closing its connections, and recreates it from the dump with `pg_restore --create`. The service keeps running while the rest is stopped. |

`user` is a string, so quote it in YAML. Postgres `database` and `role` names
are lowercase letters, digits and `_`, from a letter or `_`.

A Snapshot holds the database only: the sqlite file, or the Postgres
database. Other files in the volume, such as uploads or generated keys, are
neither saved nor put back, and a Reset leaves them as they are.

The Snapshot's files and marks are kept by a one-off container of the agent's
own image, `dockolin-agent`, with only the installation's volume mounted, no
network and a read-only root, as `user`. So a restore works whatever the
app's new images do, the ones that just failed included. `user` must be able
to write the volume's root, where it makes `snapshots/`. Each Snapshot step
has a 300 s timeout.

A volume that is already there when an installation first deploys, made by
hand or moved from elsewhere, counts as kept data: the first deploy is an
upgrade, which takes a Snapshot and never runs `firstBoot`. With `sqlite`, the
database file must then exist.

A Reset clears the database after the Snapshot: with `sqlite`, it removes the
database file and its `-wal` and `-shm`; with `postgres`, it drops the
database and creates it empty, owned by `role`. Then `beforeStart` and
`firstBoot` run. While it is under way, the mark `snapshots/reset` holds the
Snapshot it started from, so a Reset that a restart cuts short is finished by
whichever deploy comes next.

### Postgres

The database's own work runs in the template's Postgres service, with
`docker compose exec`, over its local socket. So `pg_dump` and `pg_restore`
are always the database's own version, and the agent never joins the
installation's network. A Snapshot is taken from the database container the
running version left, started as it is, never recreated from the new
template. A restore brings the database service up as the rollback renders
it, from `main`'s current template, then restores into it. The service:

- isn't a built service: it runs its own image, such as `postgres:17` (13 or
  later, for `dropdb --force`);
- mounts the volume `data`, with its database in a directory of it, so the
  dumps sit beside it: with Postgres 18's image, mount `data` at
  `/var/lib/postgresql`; before 18, mount it at `/var/lib/postgresql/data` and
  set `PGDATA: /var/lib/postgresql/data/pgdata`;
- runs as `user`, which owns the volume's files: the official image's
  `postgres` is `999:999` (`70:70` in its Alpine variant). Its entrypoint
  can't switch users with every capability dropped, so set the service's own
  `user` to the same;
- lets `role` connect over the local socket without a password, as the
  official image does, and lets it drop and create the database and connect
  to the `postgres` database, as `POSTGRES_USER` can;
- has a healthcheck, such as `pg_isready`, so the agent knows when it takes
  connections. A template whose Postgres service has no healthcheck, or
  doesn't mount `data`, is refused;
- sets its own `mem_limit` and `cpus`, as any service that isn't built.

A Postgres major upgrade isn't something a deploy does: the new major can't
start on the old one's data.

```yaml
longLived:
  snapshot:
    strategy: postgres
    service: db
    database: shop
    role: shop
```

```yaml
services:
  db:
    image: postgres:17
    user: "999:999"
    environment:
      POSTGRES_USER: shop
      POSTGRES_DB: shop
      POSTGRES_PASSWORD: only-on-the-installation-network
      PGDATA: /var/lib/postgresql/data/pgdata
    volumes:
      - data:/var/lib/postgresql/data
    healthcheck:
      test: [CMD, pg_isready, --username, shop, --dbname, shop]
      interval: 2s
      retries: 30
    restart: unless-stopped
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
nothing writes to the data until you step in. Its Deployment says which part
failed:

- `…, restore failed, stopped` when the Snapshot couldn't be put back;
- `…, rollback failed, stopped` when it was, but the previous images didn't
  start on it, or there was no earlier successful Deployment to roll back to.

A successful rollback reads `…, rolled back to 1a2b3c4`. A failed first boot
never rolls back: its project and the volume it made are removed, and the next
Deployment starts afresh.

A restore marks itself in the volume, as `snapshots/restoring`, until it
finishes. While that mark is there, the data may be half put back, so every
deploy after it stops at its Snapshot: nothing starts, no Snapshot is pruned,
and its Deployment fails with `an earlier restore didn't finish, stopped`. A
restore also ends any Reset under way, so removing the mark never resumes a
Reset on the data you put back. The agent never tries the restore again by
itself. Once you have checked the data, or restored a Snapshot by hand (see
[Restoring a Snapshot by hand](operations.md#restoring-a-snapshot-by-hand)),
remove the mark, and create a new Deployment to bring the installation back:

```sh
docker run --rm -v shop-edge-data:/data alpine rm /data/snapshots/restoring
```
