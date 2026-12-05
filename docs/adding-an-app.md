# Adding an app

How to have the agent deploy one more app repo. An app is a repo the GitHub
App is installed on whose `main` has a deploy config,
`.dockolin/deploy.yaml`. The App's installation is the list of apps: there is
no file to edit on the server, and no restart. Only the App's owner can add a
repo to it.

The agent makes the rest itself: the app's networks and subnets, its two
Pangolin sites and their Newts, and a Pangolin resource for each Preview and
each long-lived installation. Nothing in the app's repo can name its own
sites or networks: those come from the app's name, and its secrets are bound
to its repo's ID. Two installed repos can't share a name, and an app on the
server keeps its name while its repo is installed, even while that repo's
config is broken, so one app can't take over another's. What stays manual is
the app's domain in Pangolin, DNS and certificates: see
[6. DNS, certificates and the domain in Pangolin](#6-dns-certificates-and-the-domain-in-pangolin).

The steps below use the repo `you/shop`, the app `shop`, at
`shop.example.com`, with one image, `ghcr.io/you/shop`. Swap in your own.

## Before you start

- **The server runs the agent**: see [server-setup.md](server-setup.md).
- **The app runs in containers**, from images built by CI. The agent never
  builds: it pulls prebuilt images, and only from GHCR
  (`ghcr.io/<owner>/<name>`).
- **Its images are GHCR packages, public or private.** The agent reads
  public ones anonymously. For private ones, the server needs a GHCR token:
  see [Private images](server-setup.md#private-images).
- **The repo has a branch named `main`.** The agent reads the deploy config,
  the templates and the secrets lock from `main` only, and the shared
  workflows act only on `main`. A repo without one is logged once as
  `you/shop: no main, so it isn't an app`.
- **The app's name**: the repo's name, lowercased, here `shop`. It must be 1
  to 30 lowercase letters and digits, from a letter, with no hyphen, and not
  `dockolin`. A repo such as `you/shop-app` sets `name: shop` in its config.
  See [The app's name](deploy-config.md#the-apps-name).

## 1. Write the deploy config

On a branch of the app's repo, add `.dockolin/deploy.yaml` and the Preview
template beside it. The agent reads them only once the GitHub App is installed
on the repo, so they can be merged first.

A minimal config, with PR Previews only and one service:

```yaml
# .dockolin/deploy.yaml
domain: shop.example.com

# The images CI builds, one per service.
services:
  web:
    image: ghcr.io/you/shop

# Pangolin routes each Preview's host to this service's container and port.
route:
  service: web
  port: 8080
  # Optional: Pangolin's own health check of each resource.
  health: /health

# The agent's check after every deploy, run in the container. It must exit 0.
health:
  service: web
  command: [wget, -qO-, http://localhost:8080/health]

previews:
  pr:
    environment: preview
    cap: 3
    idleDays: 7
    resources:
      web: { memory: 256m, cpus: 0.5 }
```

- `environment` is the GitHub environment of the PR Previews' Deployments.
  `preview` is a name of your choice: the first Deployment creates it.
- `cap` is how many PR Previews run at once, and `idleDays` how long one
  stays after its last deploy.
- `resources` sets the memory and CPU limits of the services under
  `services`. Every service of the template needs both: from here, or from
  `mem_limit` and `cpus` in the template, as a service that isn't built
  must.
- The health command runs with `docker compose exec`, so the image needs the
  tool, here `wget`. With `health.commit`, it must also print the deployed
  commit (see [The health check](deploy-config.md#the-health-check)).

The Preview template, `.dockolin/preview.compose.yaml`, is a Compose file the
agent checks, renders and runs as the project `shop-pr-<N>`:

```yaml
# .dockolin/preview.compose.yaml
services:
  web:
    # No image: the agent sets it, pinned by digest.
    environment:
      ORIGIN: https://${DOCKOLIN_HOST:?}
    networks: [default, shop-previews]
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]

networks:
  default:
    internal: true
  # The app's own Previews network, where its Previews Newt is.
  shop-previews:
    external: true
```

Every service keeps the hardening shown: `read_only: true`, `cap_drop: [ALL]`,
`no-new-privileges`, no `ports`, and no mount but the project's own volumes and
tmpfs. A Preview template may join only the external network
`<app>-previews`. See [Templates](deploy-config.md#templates) and
[The rules a template keeps](deploy-config.md#the-rules-a-template-keeps).

Every deploy of a Preview starts from scratch, with fresh volumes. To fill one
with sample data, add `firstBoot` commands under `previews` (see
[Lifecycle phases](deploy-config.md#lifecycle-phases)). Previews are public:
anyone with the URL reaches them.

### Long-lived installations

To run Edge and Production as well, add `longLived` to the config:

```yaml
longLived:
  snapshot:
    strategy: sqlite
    database: shop.db
  resources:
    web: { memory: 512m, cpus: 1.0 }
  # In order: when both have a deploy waiting, Edge's goes first.
  environments:
    - name: edge
      host: edge.shop.example.com
    - name: production
      host: shop.example.com
```

and its template, `.dockolin/long-lived.compose.yaml`, run as the project
`shop-edge` or `shop-production`:

```yaml
# .dockolin/long-lived.compose.yaml
services:
  web:
    # Brings the installation back after a reboot: the agent doesn't.
    restart: unless-stopped
    environment:
      ORIGIN: https://${DOCKOLIN_HOST:?}
    networks: [default, shop-long-lived]
    volumes:
      - data:/data
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]

networks:
  default: {}
  shop-long-lived:
    external: true

volumes:
  # The agent makes it the installation's data volume, shop-<environment>-data.
  data: {}
```

- `name` is both the GitHub environment and the installation's name. All the
  config's environment names, the Preview pools' included, must differ.
- `host` is the domain itself or one name under it.
- `snapshot`: before each upgrade, the agent snapshots the database, here
  `shop.db` at the root of the volume `data`, and restores it if the upgrade
  fails. The Snapshot runs as `"1000:1000"` unless `user` says otherwise, and
  that user must be able to write the volume's root. For Postgres, see
  [Snapshots](deploy-config.md#snapshots).
- An installation's data volume outlives every deploy, and a teardown keeps
  it.

Every field, its shape and its limits are in
[deploy-config.md](deploy-config.md#the-config), with Slug Previews under
[`previews`](deploy-config.md#previews) and installations under
[`longLived`](deploy-config.md#longlived).

## 2. Build the images

Add a workflow that calls the shared images workflow, from your fork of
dockolin, under the same owner as the app's repo:

```yaml
# .github/workflows/images.yml
name: Images

on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
  push:
    branches: [main]
  schedule:
    - cron: "41 4 * * *"
  workflow_dispatch:

concurrency:
  group: ${{ github.event_name == 'pull_request' && format('images-pr-{0}', github.event.pull_request.number) || github.event_name == 'push' && format('images-main-{0}', github.sha) || 'images-sweep' }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

permissions: {}

jobs:
  images:
    uses: you/dockolin/.github/workflows/images.yml@<full SHA of a Release> # vX.Y.Z
    permissions:
      contents: read
      packages: write
      pull-requests: read
    with:
      services: |
        { "web": { "image": "ghcr.io/you/shop", "dockerfile": "Dockerfile" } }
```

Its `services` must match the deploy config's: the same service names and
images. A pull request's push builds each image for `linux/amd64`, tagged
`pr-<N>-<sha>` with the full commit SHA, which is what the agent waits for. A
push to `main` builds `sha-<sha>` and gives each service's digest as the
`digests` output. See [Calling it](images-workflow.md#calling-it) and
[Pinning a Release](images-workflow.md#pinning-a-release).

The first build creates each image's GHCR package, private. Either make it
public, on the package's page, **Package settings → Change visibility**, or
give the server a GHCR token that can read it (see
[Private images](server-setup.md#private-images)). Until then, the agent
logs, for example:

```text
shop-pr-12: couldn't look up the images of 1a2b3c4, so they count as not ready: GHCR token for you/shop: HTTP 401. Is the package public? For a private one, set ghcr-token with bootstrap
```

## 3. Create the other Deployments

The agent and the app's workflows talk through GitHub Deployments:

- **PR Previews**: the agent creates their Deployments itself, one per pull
  request's head commit. A same-repo pull request gets a Preview once its
  images exist. Fork and Dependabot pull requests get none. Nothing to add.
- **Slug Previews**, if the config has `previews.slug`: the app's own
  workflow builds and pushes `slug-<slug>-<sha>` for every service, then
  creates a Deployment in the Slug environment with the payload
  `{ slug, ref, sha, ttlHours }`.
- **Long-lived installations**, if the config has `longLived`: the app's own
  workflow creates a Deployment in the installation's environment, with the
  payload `{ sha, <service>: <digest>, … }`, such as a job after a `main`
  build that sends the images workflow's `digests` to `edge`.

The payloads, their rules and example workflows are in
[deployments.md](deployments.md): see
[Slug Previews](deployments.md#slug-previews) and
[Long-lived installations](deployments.md#long-lived-installations).

## 4. Add the app's secrets

Only if a lifecycle phase names a secret, such as `{ secret: SHOP_PREVIEW_PASSWORD }`:

1. Add each one as a GitHub Actions secret of the app's repo:
   **Settings → Secrets and variables → Actions**.
2. Allow GitHub Actions to open pull requests in the repo: **Settings →
   Actions → General → Allow GitHub Actions to create and approve pull
   requests**.
3. Add a workflow that calls the shared secrets workflow from your fork, with
   the server's age recipient (see
   [Calling it](secrets-workflow.md#calling-it)).
4. Once that workflow and the deploy config are on `main` (it reads the
   config from `main`), run it once by hand, and merge its
   `chore: update dockolin secrets` pull request.

The agent decrypts the secrets lock from `main` at the moment a command runs.
Nothing of the app's goes in the secrets directory by hand. Until the lock
holds every secret the config names, the agent says so when it loads the
config, such as:

```text
shop: main 1a2b3c4 has no .dockolin/secrets.lock.yaml, which the secrets its config names come from: run the secrets workflow
```

See [secrets-workflow.md](secrets-workflow.md).

## 5. Install the GitHub App on the repo

Add the app's repo to the App's installation. On github.com, signed in as the
App's owner: **Settings → Applications → Installed GitHub Apps**, then
**Configure** beside your App (`dockolin`, or whatever you named it). Under
**Repository access**, add `you/shop`, and save. See
[Registering the App](github-app.md#registering-the-app).

That is all the agent needs. On its next loop it lists the installation, finds
the repo, reads its config and starts on the app. The App's permissions are
the same for every repo, so nothing else changes.

## 6. DNS, certificates and the domain in Pangolin

These stay manual:

- **The app's domain in Pangolin**, the config's `domain`, here
  `shop.example.com`, under **Domains** in your org. Its base domain must be
  exactly the config's `domain`. Until Pangolin has it, the agent logs once:

  ```text
  shop: the deploy config at main 1a2b3c4 can't be deployed, so nothing of you/shop is: Pangolin has no domain shop.example.com
  ```

  The app's domain must not be another app's, nor under or above it: the
  agent refuses both apps then.

- **DNS**: `*.shop.example.com` must point at the Pangolin VPS, for
  `pr-<N>.shop.example.com`, the Slugs and `edge.shop.example.com`, and so
  must any installation's host that the wildcard doesn't cover, such as
  `shop.example.com` itself.
- **Certificates**: the VPS's certificates must cover the same hosts.

Don't make the app's sites or resources by hand: the agent makes them (see
[What the agent makes for the app](#what-the-agent-makes-for-the-app)).

## 7. Check that it works

Watch the agent's log, from its clone on the server:

```sh
docker compose -f agent.compose.yaml logs --follow agent | grep shop
```

On its first loop with the repo installed, the agent makes the app's sites,
writes their Newts' settings, picks its subnets, brings up its Newts, and
loads its config:

```text
shop: made its Pangolin site shop-previews (12), and wrote its Newt's settings
shop: made its Pangolin site shop-long-lived (13), and wrote its Newt's settings
shop: made shop-previews on 172.31.255.192/26, a block of its own
shop: made shop-long-lived on 172.31.255.176/28, a block of its own
shop: deploying you/shop by its config at main 1a2b3c4
```

With `longLived`, it also makes each installation's resource:

```text
shop-edge: made its Pangolin resource at edge.shop.example.com, on site shop-long-lived
shop-production: made its Pangolin resource at shop.example.com, on site shop-long-lived
```

Then open a pull request from a branch of the repo. Once its images are
built, the agent deploys it, one deploy per loop of 30 seconds:

```text
shop-pr-12: create-deployment 5d6e7f8
shop-pr-12: deploy 5d6e7f8
shop-pr-12: deployed 5d6e7f8 at https://pr-12.shop.example.com
```

The pull request's Deployment, in the `preview` environment, goes from
`queued` (waiting for images) to `in_progress`, then `success` with a link to
the Preview, or `failure`. If a deploy fails, its Deployment's description
says why, and the agent's log has the detail.

When the app doesn't start, the agent says why, once while it lasts:

- its config is refused, with the field and the reason:

  ```text
  you/shop: the deploy config at main 1a2b3c4 is refused, so nothing of it is deployed until main fixes it: previews.pr: unknown key idledays (expected environment, cap, idleDays, resources)
  ```

  A template that breaks a rule is refused the same way, under the app's
  name: `shop: the deploy config at main 1a2b3c4 is refused, so nothing of you/shop is deployed until main fixes it: …`. Fix it on `main`.

- Pangolin has no domain for it (step 6);
- another installed repo claims its name, or a domain that overlaps its own,
  in which case both wait until one of them moves:

  ```text
  shop: nothing of you/shop is deployed while someone/shop claims the name shop too
  ```

To look at what runs:

```sh
# The app's Newts, which are its record on the server
docker ps --filter label=dockolin.app=shop
# A Preview's containers, and its logs
docker ps --all --filter label=com.docker.compose.project=shop-pr-12
docker logs shop-pr-12-web-1
# The app's subnets
docker network inspect shop-previews shop-long-lived --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'
```

More log lines and their fixes are in
[Troubleshooting](operations.md#troubleshooting).

## What the agent makes for the app

All of it comes from the app's name, never from its repo:

| What                   | Name                                                                                               | Notes                                                                                                                                                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pangolin sites         | `shop-previews`, `shop-long-lived`                                                                 | Newt sites, by niceId. A site of either niceId is taken as the app's, whoever made it, and re-keyed when its Newt's settings don't match. See [Each app's Pangolin sites](deploy-config.md#each-apps-pangolin-sites). |
| Newts' settings        | `newts/shop-previews.env`, `newts/shop-long-lived.env` in the secrets directory                    | Written by the agent, mode `0600`. No lifecycle phase can read them.                                                                                                                                                  |
| Networks               | `shop-previews`, `shop-long-lived`                                                                 | Internal. The Previews join the first, the installations the second.                                                                                                                                                  |
| Subnets                | a `/26` and a `/28` from `172.31.0.0/16`                                                           | Room for 30 of the Previews' routed containers and 6 of the installations'. A config that needs more is refused. See [Each app's subnets](deploy-config.md#each-apps-subnets).                                        |
| Newts                  | the Compose project `shop-newts`, containers `shop-newts-previews-1` and `shop-newts-long-lived-1` | One per site, each on its own network and a `tunnel` network out to Pangolin. Their labels are the app's record on the server.                                                                                        |
| Preview resources      | `shop-pr-<N>` at `pr-<N>.shop.example.com`, `shop-slug-<slug>` at `<slug>.shop.example.com`        | On `shop-previews`. Made when the Preview is up, deleted when it goes.                                                                                                                                                |
| Installation resources | `shop-<environment>` at the environment's `host`                                                   | On `shop-long-lived`. Made on the first loop that has the environment.                                                                                                                                                |

Every resource is HTTP, with Pangolin's SSO off, so the app's own sign-in is
the only gate. It has one target: the routed service's container, such as
`shop-pr-12-web-1` or `shop-edge-web-1`, on `route.port`, with a health check
of `route.health` when it is set. On the first loop after a new commit on
`main`, and about every 10 minutes, the agent updates any target on the app's
own site that routes otherwise than `route` says (see
[The route](deploy-config.md#the-route)).

The agent owns a resource at a Preview's or installation's host when it has a
target on the app's own site of that kind. It leaves every other resource
alone, except one it made itself and was cut short before its target, which
it deletes. A resource at an installation's host on any other site, or in
another org, makes that installation wait:

```text
shop-edge: edge.shop.example.com is held by the Pangolin resource old-shop (42), which the agent doesn't own, so the installation waits
```

Delete that resource, and the agent makes its own on the next loop. A
Preview whose host is held fails with "Pangolin: host taken". The agent never
deletes an installation's resource when its environment leaves the config:
delete it by hand.

Never give the app's Newts, networks or sites to anything else, nor reuse
another app's or a site you made by hand.

## Removing an app

Remove the app's repo from the App's installation: **Settings → Applications
→ Installed GitHub Apps**, **Configure** beside your App, then under
**Repository access**, remove `you/shop`. Its deploys stop on the agent's next
loop, and it says when it will tear the app down:

```text
shop: you/shop left the GitHub App's installation, so its deploys stopped. It is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, unless the repo is added back before then
```

It says how long is left once an hour. Adding the repo back before then
cancels the teardown. Only a successful listing of the installation counts:
when GitHub can't be reached, nothing is torn down. The countdown lives in
the agent's memory, so a restart starts it again from 24 hours, which only
delays the teardown. The agent finds an app whose repo left from its Newts'
labels, so it finds it even after a restart, as long as the Newts' containers
are there.

Once the repo has been missing for 24 hours, the agent tears the app down. It
removes:

- the app's PR and Slug Previews: their containers, networks, volumes and
  images;
- its long-lived installations' containers, networks and images;
- the resources on its two Pangolin sites whose names start with `shop-`,
  then both sites;
- its Newts' settings, `newts/shop-previews.env` and `newts/shop-long-lived.env`;
- `shop-newts`: its two networks, then its Newts.

It keeps each installation's data volume, `shop-<environment>-data`, with its
Snapshots, and names them for you to delete by hand once you no longer need
them:

```text
shop: torn down, since you/shop left the GitHub App's installation. Kept its data volumes, with their Snapshots: delete them by hand once you no longer need them: docker volume rm shop-edge-data shop-production-data
```

It leaves the app's GHCR images and its GitHub Deployments alone, as it does
the app's domain in Pangolin, DNS and certificates: remove those by hand.
Nothing of its secrets is on the server. If a step fails, such as Pangolin
being down, or a container that isn't one of its Newts still being on one of
its networks, the agent says so and tries the whole teardown again on the
next loop:

```text
shop: couldn't finish its teardown, so it is tried again next loop: shop-previews still has stray-1 on it, which aren't its Newts
```

Until the teardown ends, no other repo can take the name `shop`.

Only removing the repo from the installation, or renaming the app (below),
tears an app down. Deleting its deploy config from `main`, or a config the
agent refuses, only stops its deploys: its Previews and installations keep
running as they are, and the app keeps its name.

### When the agent is gone

Without the agent, remove the app by hand, in the same order, so its Newts,
its record on the server, go last: see
[Cleaning up by hand](operations.md#cleaning-up-by-hand).

## Renaming a repo, or an app

The agent knows each repo by its numeric ID on GitHub, so renaming the repo
is safe: the app carries on, and the agent shows the repo's new name from the
next loop. So is a transfer to another owner, as long as the repo stays in an
installation of the App; one that takes it out counts as removing the app.
The app's name doesn't change with it when the config sets `name`. When it
doesn't, the app's name is the repo's name, so renaming the repo renames the
app too, as below.

Changing the app's name, its config's `name` or the repo's name it comes
from, tears the old name's app down, as removing the repo does: its deploys
stop at once, and its objects are torn down after 24 hours, keeping its data
volumes. The new name starts only then, so one repo never runs two apps.
Meanwhile the agent says so:

```text
shop: you/shop now names its app store, so shop's deploys stopped. shop is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, then store starts, unless the name goes back to shop before then
store: nothing of you/shop is deployed while you/shop moves from shop to store: store starts once shop is torn down
```

Changing the name back before then, by a config that reads fine, cancels it.
Only a config that reads fine starts it, too: a refused or missing one never
does. A config that breaks, or goes missing, while the name moves pauses the
move rather than cancelling it: nothing is torn down, and nothing starts,
until a config that reads fine says which name it is. If that is still the
new name, the old one is torn down when it was first due. The countdown says
how long is left once an hour.

The new name gets new everything: new sites, Newts, networks, subnets and
resources, and its templates must join its new networks, such as
`store-previews`. Its data volumes start empty: copy the old ones' data
across by hand if you need it.
