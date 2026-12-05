# Adding an app

How to have the agent deploy one more app repo, such as `dkomeza/pop`. It
takes two steps: put a deploy config on the app's `main`, then install the
GitHub App on its repo. The App is private, so only dkomeza can install it on
a repo, and its installation is the list of apps: there is no file to edit on
the server, and no restart (BAN-119).

The agent makes the rest itself: the app's networks, its Pangolin sites and
their Newts, and its long-lived installations' resources. Nothing in the
app's repo can name its own sites or networks: those come from the app's
name, and its secrets are bound to its repo's ID. Two installed repos can't share a name, and an app on
the server keeps its name while its repo is installed, even while that
repo's config is broken, so one app can't take over another's. What stays manual is the app's domain in Pangolin, DNS,
certificates: see [3. What stays manual](#3-what-stays-manual). The app's
secrets are its own GitHub Actions secrets, which its secrets workflow
encrypts for the server.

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
  `deleteResource`, `createTarget`, `listTargets`, `updateTarget`,
  `deleteTarget` and `deleteSite`. A key without `updateTarget` still
  deploys, but the agent logs that it can't keep existing resources' targets
  in line with `route` (see
  [The route](deploy-config.md#the-route)). The key reaches the whole org, so the agent's code is the
  guard: it only touches its apps' own sites, `<app>-previews` and
  `<app>-long-lived`, their Previews' resources, on their Previews sites, and
  their long-lived installations' resources, on their long-lived sites. It
  deletes a site only when it tears its app down (see
  [Removing an app](#removing-an-app)).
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

`bootstrap` asks only for the agent's own settings: the GitHub App's ID and
key, Pangolin's API URL, key and org, and the Newts' endpoint. Nothing in it
names an app. It writes everything to `$DOCKOLIN_SECRETS`, by default
`~/.config/dockolin`, outside the clone. Every directory there is `0700` and
every file `0600`. The rest of this page calls it the secrets directory.

It also makes the server's age key pair, once, and keeps the private key in
the secrets directory as `age-key`. It prints the public key, the recipient
that each app's secrets workflow encrypts to, and prints it again on every
run. On its first run, it prints, just before the command that starts the
agent:

```text
Made the age key, /home/you/.config/dockolin/age-key. Each app's secrets workflow encrypts to its recipient:
  age1…
```

The agent logs the same recipient each time it starts:

```text
This server's age recipient, which each app's secrets workflow encrypts to: age1…
```

It needs nothing on the server but bash, coreutils and Docker: it makes the
key with `age-keygen.ts` in a digest-pinned Bun image, with no network. To
rotate the key, see
[secrets-workflow.md](secrets-workflow.md#the-servers-key).

## 1. The app's repo

On the app's `main`:

- **Its deploy config**, `.dockolin/deploy.yaml`, and its templates beside it.
  See [deploy-config.md](deploy-config.md). The agent reads them only once the
  GitHub App is installed on the repo, so they can be merged first. The app's
  name is its repo's, lowercased, here `pop`; a repo whose name isn't 1 to 30
  lowercase letters and digits from a letter, with no hyphen, such as
  `dkomeza/pop-app`, sets `name: pop` in its config. See
  [The app's name](deploy-config.md#the-apps-name).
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
- **Its secrets**, if its lifecycle phases name any, such as a Preview User's
  Email and Password as `{ secret: POP_PREVIEW_PASSWORD }`: each one a GitHub
  Actions secret of the repo (**Settings → Secrets and variables → Actions**),
  and a workflow that calls the shared secrets workflow with the server's
  recipient. Run it once by hand, and merge its
  `chore: update dockolin secrets` pull request. Let GitHub Actions open pull
  requests in the repo first. See
  [secrets-workflow.md](secrets-workflow.md).

## 2. The GitHub App

Add the app's repo to the App's installation: on github.com, **Settings →
Applications → Installed GitHub Apps → dockolin → Configure**, then under
**Repository access**, add `dkomeza/pop`. See
[github-app.md](github-app.md#registering-the-app).

That is all the agent needs: on its next loop, it finds the repo, reads its
config and starts on the app. The agent sleeps 30 seconds between loops, and a
loop may run a deploy before it gets to the new app (see
[4. What the agent does](#4-what-the-agent-does)).

The App's permissions are the same for every repo, so nothing else changes.
The app's repo can call the shared images workflow already, since this repo
allows every repo of dkomeza's (see
[images-workflow.md](images-workflow.md#access-from-app-repos)).

## 3. What stays manual

In Pangolin and DNS:

- **The app's domain** in Pangolin, the `domain` of its deploy config, such as
  `pop.dkomeza.com`, under **Domains**. Until Pangolin has it, the agent logs
  `Pangolin has no domain pop.dkomeza.com`, and the app's deploys wait. It must
  not be the same as another app's domain, nor under or above it: the agent
  refuses both apps then.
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

Nothing of the app's goes in the secrets directory by hand: the agent writes
its Newts' settings to `newts/pop-previews.env` and
`newts/pop-long-lived.env` itself, where none of the app's lifecycle phases
can read them, and the app's secrets come from its secrets lock, on its
`main`.

## 4. What the agent does

On its first loop with the App installed on the repo, the agent reads the
app's deploy config, makes the app's two Pangolin sites and writes their
Newts' settings, picks the app's two subnets, brings up `pop-newts` (the
app's two networks and Newts) on them, and makes each long-lived
installation's resource:

```sh
docker compose -f agent.compose.yaml logs agent | grep pop
```

```text
pop: made its Pangolin site pop-previews (12), and wrote its Newt's settings
pop: made its Pangolin site pop-long-lived (13), and wrote its Newt's settings
pop: made pop-previews on 172.31.255.64/26, a block of its own
pop: made pop-long-lived on 172.31.255.160/28, a block of its own
pop: deploying dkomeza/pop by its config at main 1a2b3c4
pop-edge: made its Pangolin resource at edge.pop.dkomeza.com, on site pop-long-lived
```

There are no subnets to pick: the agent picks the app's own, a `/26` for
`pop-previews` and a `/28` for `pop-long-lived`, from `172.31.0.0/16`, which
is kept for apps' networks. Keep every other network on the server out of
that range. A `/26` has room for 30 of the app's Previews' routed containers
and a `/28` for 6 of its installations', and the agent refuses a deploy config
that needs more: see
[Each app's subnets](deploy-config.md#each-apps-subnets).

To see the app's subnets later, inspect its networks:

```sh
docker network inspect pop-previews pop-long-lived --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'
```

From then on, a pull request on the app's repo gets a Preview, and its
`preview` Deployment says how it went.

When the agent can't deploy the app, it says why once, while it lasts: its
config is refused, Pangolin has no domain for it yet, or another installed
repo claims its name or a domain that overlaps its own, in which case both
wait until one of them moves:

```text
pop: nothing of dkomeza/pop is deployed while someone/pop claims the name pop too
```

## Removing an app

Remove the app's repo from the App's installation: **Settings → Applications
→ Installed GitHub Apps → dockolin → Configure**, then under **Repository
access**, remove `dkomeza/pop`. Its deploys stop on the agent's next loop,
and it says when it will tear the app down:

```text
pop: dkomeza/pop left the GitHub App's installation, so its deploys stopped. It is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, unless the repo is added back before then
```

It says how long is left once an hour. Adding the repo back before then
cancels the teardown. Only a successful listing of the installation counts:
when GitHub can't be reached, nothing is torn down. The countdown lives in
the agent's memory, so a restart starts it again from 24 hours, which only
delays the teardown. The agent finds an app whose repo left from its Newts'
labels, so it finds it even after a restart.

Once the repo has been missing for 24 hours, the agent tears the app down. It
removes:

- the app's PR and Slug Previews, with their volumes;
- its long-lived installations' containers;
- its resources on its two Pangolin sites, and both sites;
- its Newts' settings, `newts/pop-previews.env` and `newts/pop-long-lived.env`;
- `pop-newts`: its Newts and its two networks.

It keeps each installation's data volume, `pop-<environment>-data`, with its
Snapshots, and names them for you to delete by hand once you no longer need
them:

```text
pop: torn down, since dkomeza/pop left the GitHub App's installation. Kept its data volumes, with their Snapshots: delete them by hand once you no longer need them: docker volume rm pop-edge-data pop-production-data
```

It leaves the app's GHCR images and its GitHub Deployments alone, as it does
the app's domain in Pangolin, DNS and certificates: remove those by hand.
Nothing of its secrets is on the server. If a step fails, such as Pangolin being down, the agent says
so and tries the whole teardown again on the next loop. Until the teardown
ends, no other repo can take the name `pop`.

Only removing the repo from the installation, or renaming the app (below),
tears an app down. Deleting its deploy config from `main`, or a config the
agent refuses, only stops its deploys: its Previews and installations keep
running as they are, and the app keeps its name.

## Renaming a repo, or an app

The agent knows each repo by its numeric ID on GitHub, so renaming the repo,
or transferring it to another owner within the installation, is safe: the
app carries on, and the agent shows the repo's new name from the next loop.
The app's name doesn't change with it when the config sets `name`. When it
doesn't, the app's name is the repo's name, so renaming the repo renames the
app too, as below.

Changing the app's name, its config's `name` or the repo's name it comes
from, tears the old name's app down, as removing the repo does: its deploys
stop at once, and its objects are torn down after 24 hours, keeping its data
volumes. The new name starts only then, so one repo never runs two apps.
Meanwhile the agent says so:

```text
pop: dkomeza/pop now names its app shop, so pop's deploys stopped. pop is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, then shop starts, unless the name goes back to pop before then
shop: nothing of dkomeza/pop is deployed while dkomeza/pop moves from pop to shop: shop starts once pop is torn down
```

Changing the name back before then, by a config that reads fine, cancels it.
Only a config that reads fine starts it, too: a refused or missing one never
does. A config that breaks, or goes missing, while the name moves pauses the
move rather than cancelling it: nothing is torn down, and nothing starts,
until a config that reads fine says which name it is. If that is still the
new name, the old one is torn down when it was first due. The countdown says
how long is left once an hour. The new name's data volumes start empty: copy
the old ones' data across by hand if you need it.
