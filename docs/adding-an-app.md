# Adding an app

How to have the agent deploy one more app repo, such as `dkomeza/pop`. The
app's repo fills in its side (its deploy config, templates and workflows), and
the server fills in the rest: the GitHub App's installation, the app's domain
in Pangolin, DNS and certificates, its secrets, and its line in the list of
apps. The agent makes the rest itself: the app's networks, its Pangolin sites
and their Newts, and its long-lived installations' resources. Nothing in the
app's repo can name its own sites, networks or secrets: those come from the
server, so one app can't take over another's.

The steps below are for `pop`. Swap in your app's name.

## Before the first app

Do this once, when the server doesn't run the agent yet:

- **Docker** with Compose v2 on the home server, with default address pools
  that leave out `172.31.0.0/16`, which is kept for apps' networks. Docker's
  own defaults end with it, so a Preview's default network could take it
  whole. Set `default-address-pools` in `/etc/docker/daemon.json` as
  [Each app's subnets](deploy-config.md#each-apps-subnets) shows, then restart
  Docker. The pools apply only to networks made after the restart.
- **Pangolin** (Community edition) on a VPS, with its Integration API on:
  `flags.enable_integration_api: true` in Pangolin's `config/config.yml`, and a
  Traefik route from a host of your choice (such as
  `api.pangolin.example.com`) to Pangolin's port 3003. Its URL, ending in
  `/v1`, is the Integration API URL that `bootstrap` asks for.
- **A Pangolin org API key** with these actions, and no others: `createSite`,
  `listSites`, `getSite`, `reGenerateSecret`, `listOrgDomains`,
  `listResources`, `getResource`, `createResource`, `updateResource`,
  `deleteResource`, `createTarget`, `listTargets` and `deleteTarget`. The key
  reaches the whole org, so the agent's code is the guard: it only touches its
  apps' own sites, `<app>-previews` and `<app>-long-lived`, their Previews'
  resources, on their Previews sites, and their long-lived installations'
  resources, on their long-lived sites.
- **The Newts' endpoint**: the URL every app's Newts reach Pangolin at, such
  as `https://pangolin.example.com`. `bootstrap` asks for it, and writes it to
  `agent.env` as `NEWT_ENDPOINT`.
- **The GitHub App**, registered and installed on `dkomeza/dockolin`: see
  [github-app.md](github-app.md).

Then, from a clone of this repo's `main` on the server:

```sh
./bootstrap
docker compose -f agent.compose.yaml up -d --build
```

`bootstrap` writes everything to `$DOCKOLIN_SECRETS`, by default
`~/.config/banki-preview`, outside the clone. Every directory there is `0700`
and every file `0600`. The rest of this page calls it the secrets directory.

## 1. The app's repo

On the app's `main`:

- **Its deploy config**, `.dockolin/deploy.yaml`, and its templates beside it.
  See [deploy-config.md](deploy-config.md). The agent reads them only once the
  app is in the server's list, so they can be merged first.
- **Its images**: a workflow that calls the shared one. See
  [images-workflow.md](images-workflow.md). After its first build, make each
  image's GHCR package public (the package's **Package settings → Change
  visibility**). The agent and Docker read them anonymously.
- **The Deployments the agent doesn't make**, if the app has those pools. The
  agent creates PR Previews' Deployments itself. A Slug Preview's Deployment
  comes from the app's own workflow, which also builds its images as
  `slug-<slug>-<sha>`. A long-lived installation's comes from the app's
  workflow too, after a `main` build, with the build's digests in its payload.
  See [deploy-config.md](deploy-config.md#previews) and
  [`longLived`](deploy-config.md#longlived) for their payloads. banki's
  [slug-preview.yml](https://github.com/dkomeza/banki/blob/main/.github/workflows/slug-preview.yml)
  and the `edge` job of its
  [main-images.yml](https://github.com/dkomeza/banki/blob/main/.github/workflows/main-images.yml)
  are the worked examples.

## 2. The GitHub App

Add the app's repo to the App's installation: on github.com, **Settings →
Applications → Installed GitHub Apps → dockolin → Configure**, then under
**Repository access**, add `dkomeza/pop`. See
[github-app.md](github-app.md#registering-the-app).

The App's permissions are the same for every repo, so nothing else changes.
The app's repo can call the shared images workflow already, since this repo
allows every repo of dkomeza's (see
[images-workflow.md](images-workflow.md#access-from-app-repos)).

## 3. Pangolin and DNS

What stays manual:

- **The app's domain** in Pangolin, the `domain` of its deploy config, such as
  `pop.dkomeza.com`, under **Domains**. Until Pangolin has it, the agent logs
  `Pangolin has no domain pop.dkomeza.com`, and the app's deploys wait. It must
  not be the same as another app's domain, nor under or above it: the agent
  refuses the app then.
- **DNS**: `*.pop.dkomeza.com` must point at the VPS, along with any
  installation's host that the wildcard doesn't cover, such as
  `pop.dkomeza.com` itself.
- **Certificates**: the VPS's certificate must cover the same hosts.

The agent makes everything else in Pangolin (BAN-121):

- **The app's two sites**, `pop-previews` and `pop-long-lived`, both of type
  Newt, and their Newts' settings. See
  [Each app's Pangolin sites](deploy-config.md#each-apps-pangolin-sites).
  Don't make them by hand: a site of either niceId is taken as the app's, and
  the agent re-keys it.
- **A resource for each long-lived installation**: an HTTP resource at the
  installation's `host`, on the long-lived site, with SSO off, targeting
  `http`, the container `<app>-<environment>-<service>-1` (such as
  `pop-edge-web-1`) and the route's port. A resource at the host on the
  app's long-lived site is taken as the agent's, whoever made it. One at the
  host on any other site (or in another org) makes the installation wait, and
  the agent logs it: delete that resource, and the agent makes its own on the
  next loop.

Never reuse a site or a Newt of another app's, or the homelab's.

## 4. The list of apps

Add the app's line to `apps` in the secrets directory:

```text
# <name> <owner/repo>
banki dkomeza/banki
pop dkomeza/pop
```

The name is lowercase letters and digits, starting with a letter, with no
hyphen. Every Docker object of the app starts with it. See
[deploy-config.md](deploy-config.md#the-servers-list-of-apps) for each field.

There are no subnets to pick: the agent picks the app's own, a `/26` for
`pop-previews` and a `/28` for `pop-long-lived`, from `172.31.0.0/16`, which
is kept for apps' networks. Keep every other network on the server out of
that range. A `/26` has room for 30 of the app's Previews' routed containers
and a `/28` for 6 of its installations', and the agent refuses a deploy config
that needs more: see
[Each app's subnets](deploy-config.md#each-apps-subnets).

## 5. Its secrets directory

Run `bootstrap` again:

```sh
./bootstrap
```

Press Enter for every value it already has. For the new app, it makes
`app-secrets/pop`. It asks nothing about the app's Newts: the agent makes the
app's sites and writes their Newts' settings to `newts/pop-previews.env` and
`newts/pop-long-lived.env` itself, where none of the app's lifecycle phases
can read them.

## 6. Its secrets

The files that the app's lifecycle phases name as `{ secret: <file> }`, such as a
Preview User's Email and Password, go in `app-secrets/pop`. `bootstrap` writes
only banki's. Write the app's by hand, as the user who owns the secrets
directory, without echoing the value:

```sh
dir="${DOCKOLIN_SECRETS:-$HOME/.config/banki-preview}/app-secrets/pop"
read -r -s -p "preview-password: " value && echo
(umask 077 && printf '%s\n' "$value" >"$dir/preview-password")
unset value
```

Keep the file `0600`. The agent reads an app's secret each time a command
that names it runs, so a changed file applies from the next deploy, without a restart. Put only
files there that the app's containers may see: any of its lifecycle phases'
commands can name any of them.

## 7. Restart the agent

The agent reads the list of apps only on start:

```sh
docker compose -f agent.compose.yaml up -d --force-recreate
```

On start, it logs a line for each app:

```text
pop: watching dkomeza/pop, with its secrets in /run/secrets/app-secrets/pop
```

It stops instead, saying why, when a line of the list is refused. On its first
loop it makes the app's two Pangolin sites and writes their Newts' settings,
picks the app's two subnets, brings up `pop-newts` (the app's two networks and
Newts) on them, then reads the app's deploy config, and makes each long-lived
installation's resource:

```sh
docker compose -f agent.compose.yaml logs agent | grep pop
```

```text
pop: made its Pangolin site pop-previews (12), and wrote its Newt's settings
pop: made its Pangolin site pop-long-lived (13), and wrote its Newt's settings
pop: made pop-previews on 172.31.255.64/26, a block of its own
pop: made pop-long-lived on 172.31.255.160/28, a block of its own
pop-edge: made its Pangolin resource at edge.pop.dkomeza.com, on site pop-long-lived
```

To see the app's subnets later, inspect its networks:

```sh
docker network inspect pop-previews pop-long-lived --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'
```

From then on, a pull request on the app's repo gets a Preview, and its
`preview` Deployment says how it went.
