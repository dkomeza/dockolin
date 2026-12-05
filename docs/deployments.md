# Deployments

The agent and an app's workflows talk to each other only through the app
repo's GitHub Deployments. GitHub never reaches the server: the agent reads
each app's Deployments on every loop, and writes their statuses as it works.
A Deployment says what to deploy, and its latest status says how it went.

Each pool in the [deploy config](deploy-config.md#the-config) names its own
GitHub environment, and each environment holds one kind of Deployment:

| Pool                      | Its environment                           | Who creates its Deployments | Payload                                        |
| ------------------------- | ----------------------------------------- | --------------------------- | ---------------------------------------------- |
| PR Previews               | `previews.pr.environment`                 | The agent                   | `{ pr }`                                       |
| Slug Previews             | `previews.slug.environment`               | The app's own workflow      | `{ slug, ref, sha, ttlHours }`                 |
| A long-lived installation | its `name` under `longLived.environments` | The app's own workflow      | `{ sha, <service>: <digest>, … }`, and `reset` |

The environment names are the config's own choice: nothing has a default.
They must all differ, or the config is refused with
`the environment <name> is used twice: each pool needs its own`. GitHub makes
an environment when its first Deployment is created, so none needs setting up
by hand.

This page uses the app `shop`, from the repo `you/shop`, at
`shop.example.com`, with two built services, `api` and `web`, whose images are
`ghcr.io/you/shop-api` and `ghcr.io/you/shop-web`. Its config's pools are,
leaving out the fields this page doesn't need, such as `longLived.snapshot`:

```yaml
previews:
  pr:
    environment: preview
    cap: 5
    idleDays: 7
  slug:
    environment: slug-preview
    cap: 5
longLived:
  environments:
    - name: edge
      host: edge.shop.example.com
      resettable: true
      firstBoot:
        - name: seed
          service: api
          command: [bun, run, seed]
    - name: production
      host: shop.example.com
```

Every deploy, of any pool, uses the deploy config, templates, lifecycle
commands and secrets lock on the app's `main` as they are now, not as they
were at the commit it deploys. A pull request's changes to `.dockolin/` reach
its own Preview only once they are merged. See
[How the agent reads it](deploy-config.md#how-the-agent-reads-it).

## PR Previews

The agent makes these itself. The app's part is to build the images, which
the shared [images workflow](images-workflow.md#what-it-does) does on every
push to a pull request.

**Which pull requests get one.** An open pull request whose head branch is in
the app's own repo, and whose author isn't `dependabot[bot]`. A fork's pull
request, Dependabot's, or one whose head repo was deleted gets none: its code
would run on the server. The images workflow builds images by the same rule.
Should such a pull request have anything left over, a Preview, a resource or a
Deployment, the agent removes it as if the pull request were closed. Any other
bot, such as Renovate, gets a Preview when its branch is in the repo.

**The Deployment.** For each such pull request whose head commit has no
Deployment yet, the agent creates one in `previews.pr.environment`:

```json
{
  "ref": "<the head commit's full SHA>",
  "environment": "preview",
  "payload": { "pr": 12 },
  "description": "Preview of PR #12",
  "required_contexts": [],
  "auto_merge": false,
  "transient_environment": true
}
```

and marks it `queued`, `waiting for images of 1a2b3c4`. In that environment
it reads only Deployments whose payload's `pr` is a positive whole number, and
leaves every other alone. Other tooling may share the environment, as long as
its payloads have no `pr`.

**The images.** The agent deploys the head commit once every service in the
config's `services` has an image tagged `pr-<N>-<sha>`, where `<sha>` is the
head commit's full 40-character SHA, such as
`ghcr.io/you/shop-api:pr-12-1a2b3c4d…` and `ghcr.io/you/shop-web:pr-12-1a2b3c4d…`.
It looks them up in GHCR, anonymously or with the server's GHCR token (see
[Private images](server-setup.md#private-images)), and pulls them by digest. The `pr-<N>` tag the images workflow also pushes isn't
used. Until every image is there, the Deployment stays `queued`, for as long
as it takes: a PR Preview never times out waiting. A lookup that fails counts
as not ready, and is logged:

```text
shop-pr-12: couldn't look up the images of 1a2b3c4, so they count as not ready: GHCR token for you/shop-api: HTTP 401. Is the package public? For a private one, set ghcr-token with bootstrap
```

**The deploy.** Every deploy starts from scratch: the previous Preview of the
pull request goes with its volumes, then the new one is pulled, its
`beforeStart` and `firstBoot` run, it starts, its
[health check](deploy-config.md#the-health-check) passes, and Pangolin routes
`https://pr-<N>.<domain>` to it. So a Preview's data never outlives a push.
The resource has SSO off: anyone with the URL reaches the Preview. A deploy
that fails leaves the Preview stopped, with no resource, and is never tried
again: the pull request waits for its next push. A push while a Deployment
waits makes a new Deployment for the new head, and the older ones go
`inactive` once the new one is done.

**Idle removal.** Once a Preview's last deploy is `idleDays` ago, by its
`deployed-at` label, the agent removes it, whatever its state, and marks its
Deployment `inactive`, `idle for 7 days, push to rebuild`. It stays down until
the pull request's next push, even when it is closed and reopened meanwhile.

**Eviction.** `cap` counts the pool's Previews that hold room: any of whose
services is running, restarting or paused. A failed, stopped Preview doesn't
count. Before a deploy that would go over the cap, the agent evicts the
Preview whose last deploy is oldest (one without a `deployed-at` label first,
and on a tie the lower pull request), never the one it is deploying. It marks
the evicted Preview's Deployment `inactive`, `evicted, push to rebuild`,
deletes its resource and removes it, with its volumes. It stays down until its
pull request's next push. Slug Previews have a cap of their own: the two pools
never evict each other's.

**Closing.** When a pull request closes, or stops being one that gets a
Preview, the agent deletes its resource, removes its Preview with its
volumes, networks and local images, and marks each of its Deployments that
isn't `inactive` yet `inactive`, `PR closed`. A pull request reopened at the
same commit gets a new Deployment, unless its Preview had been evicted or gone
idle: that one waits for a push.

## Slug Previews

A Slug Preview is a Preview of a branch under a name of its own,
`https://<slug>.<domain>`, such as `https://checkout.shop.example.com`, for as
many hours as its Deployment asks. The app's own workflow makes it, in three
steps:

1. Build each service in the config's `services` and push it tagged
   `slug-<slug>-<sha>`, where `<sha>` is the commit's full 40-character SHA:
   `ghcr.io/you/shop-api:slug-checkout-1a2b3c4d…`. Build for the server's
   platform, `linux/amd64` on an x86 server. The shared images workflow
   builds no Slug images.
2. Create a Deployment in `previews.slug.environment`, with `ref` set to that
   same full SHA, `required_contexts: []` and `auto_merge: false`, and the
   payload:

   ```json
   { "slug": "checkout", "ref": "checkout-redesign", "sha": "<the full SHA>", "ttlHours": 72 }
   ```

3. Leave the rest to the agent. It marks the Deployment `queued` until the
   images are there, then deploys it as it deploys a PR Preview, from
   scratch, and marks it `success` with the Preview's URL.

**The payload.** Each field must be exactly right, or the Deployment is
marked `failure`, `invalid slug`, once, and never deployed:

| Field      | What it must be                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `slug`     | A string that is a valid Slug, not reserved: see below.                                         |
| `ref`      | A non-empty string: the branch, for people reading it. The agent doesn't use it.                |
| `sha`      | A string equal to the Deployment's own commit, the `ref` it was created at, in any letter case. |
| `ttlHours` | A JSON number that is a whole number, at least 1. Above 336 (two weeks), the agent uses 336.    |

So `"72"`, `2.5`, `0` or a missing field are each refused. The agent reads
every Deployment of the environment as a Slug Preview's, so use the
environment for nothing else. An invalid Deployment never counts as its
Slug's newest: an older, good one keeps serving.

**The Slug.** 2 to 40 characters: lowercase letters, digits and hyphens,
starting with a letter and ending with a letter or digit, with no `--`, and
not starting with `pr-`. It must not be reserved. These are reserved:

- the agent's own list: `www`, `api`, `app`, `admin`, `auth`, `mail`,
  `status`, `preview`, `previews`, `edge`, `prod`, `production`, `staging`;
- the app's own name, here `shop`;
- the config's `previews.slug.reserved`;
- the first label of each long-lived installation's host, other than the
  bare domain: here `edge`, from `edge.shop.example.com`.

**Newest wins.** Each Slug is served by its newest good Deployment, by
creation time, then ID. A new Deployment of the same Slug, at another commit
or the same one, deploys from scratch over the old Preview. Once it is done,
the older ones go `inactive`, `superseded by a newer deploy`.

**Time to live.** `ttlHours` counts from the newest Deployment's creation, so
a new Deployment of the Slug starts it again. Once it runs out, the agent
marks that Deployment `inactive`, `expired after 72 h, dispatch again to
rebuild`, deletes the resource and removes the Preview with its volumes,
whatever the Deployment's status: waiting, success or failure.

**Waiting for images.** The Deployment stays `queued`, `waiting for images
of 1a2b3c4`, while any image is missing. Once GHCR has answered that one is
missing (an HTTP 404) and the Deployment is at least an hour old, the agent
marks it `failure`, `images never arrived, dispatch again`. A lookup that
fails for another reason confirms nothing, so the Deployment keeps waiting.

**A failed build.** The workflow may mark its Deployment `failure` when its
build fails. An older Preview of the same Slug that still runs then goes,
with its resource, since nothing serves the Slug's newest commit.

**Taking a Slug down.** Mark its newest Deployment `inactive`. On its next
loop, the agent deletes the resource and removes the Preview. Before a Slug
deploy writes anything, and again before its `afterHealthy`, the agent reads
the Deployment's latest status: when it is `inactive`, the agent writes
nothing over it, and stops a deploy that failed. It logs:

```text
shop-slug-checkout: taken down before it deployed, so not deploying it
```

When that read fails, the action fails and the next loop tries again. Write
only `failure` or `inactive` statuses from the workflow: `queued`,
`in_progress` and `success` are the agent's.

**The cap.** `cap` works as the PR pool's: before a deploy that would go
over it, the Slug Preview whose last deploy is oldest is evicted (on a tie,
the Slug first in the alphabet), and its Deployment marked `inactive`,
`evicted, dispatch again to rebuild`.

**Cleaning up its images.** Neither the images workflow's cleanup nor its
sweep touches a `slug-…` tag (see [Cleanup](images-workflow.md#cleanup)), so
the app deletes its Slug images itself, or they stay on GHCR.

### An example workflow

A dispatch on a branch builds both images and creates the Deployment; with
`down` set, it takes the Slug down instead. Each action is pinned by its full
SHA, the same ones the [images workflow](../.github/workflows/images.yml)
pins. The `COMMIT` build argument is for an app whose
[health check](deploy-config.md#the-health-check) reports its commit: pass it
the way your images workflow call's `commit-arg` does, or the deploy fails
with `health reports wrong commit`.

```yaml
name: Slug Preview

on:
  workflow_dispatch:
    inputs:
      slug:
        description: The Slug, such as checkout
        required: true
      ttl-hours:
        description: How many hours it stays up, 1 to 336
        default: "72"
      down:
        description: Take the Slug Preview down instead
        type: boolean
        default: false

concurrency:
  group: slug-preview-${{ inputs.slug }}

permissions: {}

env:
  SLUG: ${{ inputs.slug }}
  TTL_HOURS: ${{ inputs.ttl-hours }}
  ENVIRONMENT: slug-preview

jobs:
  build:
    if: ${{ !inputs.down }}
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      contents: read
      packages: write
    strategy:
      matrix:
        include:
          - image: ghcr.io/you/shop-api
            dockerfile: apps/api/Dockerfile
          - image: ghcr.io/you/shop-web
            dockerfile: apps/web/Dockerfile
    steps:
      - name: Check the inputs
        run: |
          set -euo pipefail
          if ! [[ "$SLUG" =~ ^[a-z][a-z0-9-]{0,38}[a-z0-9]$ ]] || [[ "$SLUG" == *--* || "$SLUG" == pr-* ]]; then
            echo "::error::$SLUG isn't a Slug"
            exit 1
          fi
          if ! [[ "$TTL_HOURS" =~ ^[1-9][0-9]*$ ]]; then
            echo "::error::ttl-hours must be a whole number of hours, at least 1"
            exit 1
          fi
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1
      - uses: docker/login-action@dbcb813823bdd20940b903addbd779551569679f # v4.6.0
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0
        with:
          context: .
          file: ${{ matrix.dockerfile }}
          platforms: linux/amd64
          push: true
          tags: ${{ matrix.image }}:slug-${{ inputs.slug }}-${{ github.sha }}
          build-args: COMMIT=${{ github.sha }}
          provenance: false
          sbom: false

  deploy:
    needs: build
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      deployments: write
    steps:
      - name: Create the Slug Preview's Deployment
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          set -euo pipefail
          jq -n \
            --arg environment "$ENVIRONMENT" \
            --arg slug "$SLUG" \
            --arg branch "$GITHUB_REF_NAME" \
            --arg sha "$GITHUB_SHA" \
            --argjson ttl "$TTL_HOURS" \
            '{
              ref: $sha,
              environment: $environment,
              payload: { slug: $slug, ref: $branch, sha: $sha, ttlHours: $ttl },
              description: "Slug Preview \($slug)",
              required_contexts: [],
              auto_merge: false
            }' | gh api "repos/$GITHUB_REPOSITORY/deployments" --input -

  down:
    if: ${{ inputs.down }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      deployments: write
    steps:
      - name: Mark the Slug's newest Deployment inactive
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          set -euo pipefail
          id="$(gh api "repos/$GITHUB_REPOSITORY/deployments?environment=$ENVIRONMENT&per_page=100" |
            jq --arg slug "$SLUG" 'map(select((.payload | if type == "string" then (try fromjson catch {}) else . end | .slug?) == $slug)) | first | .id // empty')"
          if [ -z "$id" ]; then
            echo "::error::No Deployment of $SLUG among the newest 100"
            exit 1
          fi
          gh api --method POST "repos/$GITHUB_REPOSITORY/deployments/$id/statuses" \
            -f state=inactive -f description="taken down by hand"
```

`github.sha` is the head of the branch the workflow was dispatched on, and
`required_contexts: []` lets GitHub create the Deployment while the commit's
checks still run. The job checks the Slug's shape, but not whether it is
reserved: a reserved one is marked `invalid slug`.

## Long-lived installations

An installation, such as Edge or Production, keeps its data from one deploy
to the next. Each Deployment in its environment says which images to run,
by digest. The app's own workflows create them: one after each `main` build
for Edge, say, and one per Release for Production.

**The payload.**

```json
{
  "sha": "<the full SHA>",
  "api": "sha256:<64 hex characters>",
  "web": "sha256:<64 hex characters>"
}
```

| Field       | What it must be                                                                                          |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `sha`       | A string equal to the Deployment's own commit, the `ref` it was created at, in any letter case.          |
| `<service>` | One for each service in the config's `services`: `sha256:` and 64 lowercase hex characters.              |
| `reset`     | Optional. Exactly `true` asks for a Reset, on an environment with `resettable: true`. Ignored otherwise. |

Any other field is ignored. Each digest pins the service's image, so the
agent deploys `ghcr.io/you/shop-api@sha256:…`. The images workflow's
`digests` output, on a push to `main`, is exactly the map of services to
digests: add `sha` to it. Create the Deployment with `ref` set to the full
SHA, `required_contexts: []` and `auto_merge: false`; the job's token needs
`deployments: write`.

A Deployment whose payload is wrong, and that still waits (no status, or
`pending`, `queued` or `in_progress`), is marked `failure`, `invalid
payload`, once, and never deployed.

**Newest wins.** Only an environment's newest Deployment, by creation time,
then ID, is ever deployed, and only while it waits. Older ones still waiting
are marked `inactive`, `superseded by a newer deploy`, at once. When the
newest is invalid, nothing is deployed in its place. Once the newest ended,
in `success` or `failure`, the agent does nothing more: it never brings back
an installation someone stopped, and a failed deploy is never tried again. To
deploy again, even the same build, create a new Deployment. One left
`in_progress` by an agent restart is deployed again on the next loop.

**What a deploy does.** The first deploy into an empty data volume is a first
boot: `beforeStart`, then `firstBoot`. Every later one is an upgrade: the
agent pulls the new images, stops the running version (a `postgres`
Snapshot's database keeps running), takes a Snapshot of its database, runs
`beforeStart`, and starts the new images. If the upgrade fails, the agent
restores the Snapshot and starts the images of the environment's newest
`success` Deployment again. A Reset takes the Snapshot, clears the database,
then runs `beforeStart` and `firstBoot` again. See
[Lifecycle phases](deploy-config.md#lifecycle-phases) and
[Snapshots](deploy-config.md#snapshots).

The installation's template, lifecycle commands, `variables` and secrets are
`main`'s current ones, whichever commit the Deployment deploys, and so is the
rollback's. A Release of an older build runs today's template and today's
`beforeStart`, such as its migrations. A change to the config deploys
nothing by itself: only a new Deployment does.

**Images must still exist.** The images workflow's sweep keeps the ten newest
`main` builds of each package (see [The sweep](images-workflow.md#the-sweep)).
A Deployment of an older build fails with `couldn't pull the images`: an
upgrade then starts the previous success's images again, and a first boot
removes what it made.

### Edge, after each `main` build

Add a job to the app's [images workflow caller](images-workflow.md#calling-it),
after the `images` job. It runs on a push to `main` only, when `digests` is
set:

```yaml
edge:
  needs: images
  if: github.event_name == 'push'
  runs-on: ubuntu-latest
  timeout-minutes: 5
  permissions:
    deployments: write
  steps:
    - name: Deploy this build to Edge
      env:
        GH_TOKEN: ${{ github.token }}
        DIGESTS: ${{ needs.images.outputs.digests }}
      run: |
        set -euo pipefail
        jq -n --arg sha "$GITHUB_SHA" --argjson digests "$DIGESTS" '{
          ref: $sha,
          environment: "edge",
          payload: ({ sha: $sha } + $digests),
          description: "main at \($sha[0:7])",
          required_contexts: [],
          auto_merge: false
        }' | gh api "repos/$GITHUB_REPOSITORY/deployments" --input -
```

With a top-level `permissions: {}`, as the caller has, each job asks for its
own, so the `edge` job needs its `deployments: write`.

### Production, on a Release

A Release deploys to Production the very images Edge ran for its commit,
read back from Edge's Deployment of that commit:

```yaml
name: Production

on:
  release:
    types: [published]

permissions: {}

jobs:
  production:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      deployments: write
    steps:
      - name: Deploy the Release's build to Production
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          set -euo pipefail
          payload="$(gh api "repos/$GITHUB_REPOSITORY/deployments?environment=edge&sha=$GITHUB_SHA" |
            jq -c 'map(.payload | if type == "string" then fromjson else . end) | first // empty | del(.reset)')"
          if [ -z "$payload" ]; then
            echo "::error::Edge has no Deployment of $GITHUB_SHA to promote"
            exit 1
          fi
          jq -n --arg sha "$GITHUB_SHA" --argjson payload "$payload" '{
            ref: $sha,
            environment: "production",
            payload: $payload,
            description: "Release \($sha[0:7])",
            required_contexts: [],
            auto_merge: false
          }' | gh api "repos/$GITHUB_REPOSITORY/deployments" --input -
```

On a `release` event, `github.sha` is the commit the Release's tag points
to. `del(.reset)` keeps an Edge Reset from reaching Production, which isn't
`resettable` anyway.

### A Reset

A Reset clears an installation's database and runs its `firstBoot` again,
such as Edge's sample data. Its environment needs `resettable: true` and a
`firstBoot`. A Deployment with `reset: true` asks for it. A newer push
doesn't lose it: when an older Deployment still waiting carries the mark, the
newest one deploys as a Reset. A dispatch on `main` that resets Edge to
`main`'s current build:

```yaml
name: Reset Edge

on:
  workflow_dispatch:

permissions: {}

jobs:
  reset:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      deployments: write
    steps:
      - name: Deploy Edge's build of main again, as a Reset
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          set -euo pipefail
          payload="$(gh api "repos/$GITHUB_REPOSITORY/deployments?environment=edge&sha=$GITHUB_SHA" |
            jq -c 'map(.payload | if type == "string" then fromjson else . end) | first // empty')"
          if [ -z "$payload" ]; then
            echo "::error::Edge has no Deployment of $GITHUB_SHA yet"
            exit 1
          fi
          jq -n --arg sha "$GITHUB_SHA" --argjson payload "$payload" '{
            ref: $sha,
            environment: "edge",
            payload: ($payload + { reset: true }),
            description: "Reset to \($sha[0:7])",
            required_contexts: [],
            auto_merge: false
          }' | gh api "repos/$GITHUB_REPOSITORY/deployments" --input -
```

A Reset clears only the database the Snapshot strategy names: other files
in the data volume, such as uploads, stay.

## Statuses the agent sets

The agent writes each status with `auto_inactive: false`, so one Preview's
success never marks another's inactive in a shared environment. GitHub
limits a description to 140 characters, and the agent cuts it there. Only a
`success` has an `environment_url`. The detail of a failure is in the
agent's log, under the project's name, such as `shop-pr-12:`,
`shop-slug-checkout:` or `shop-edge:` (see [Logs](operations.md#logs)).

### PR Previews

| State         | Description                                                              | When                                                           |
| ------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `queued`      | `waiting for images of <sha7>`                                           | The agent created it, and its images aren't all there yet.     |
| `in_progress` | `starting <sha7>`                                                        | The deploy started.                                            |
| `success`     | `deployed <sha7>`, with `https://pr-<N>.<domain>`                        | It is healthy and routed.                                      |
| `success`     | `deployed <sha7>, <reason>`                                              | As above, but an `afterHealthy` command failed. It still runs. |
| `failure`     | a reason: see [Failure reasons](#failure-reasons)                        | The deploy failed. The Preview is left stopped.                |
| `inactive`    | `superseded by a newer deploy`                                           | A newer Deployment of the same pull request is done.           |
| `inactive`    | `PR closed`                                                              | The pull request closed, or no longer gets a Preview.          |
| `inactive`    | `evicted, push to rebuild`                                               | Evicted to make room. Waits for a push.                        |
| `inactive`    | `idle for <idleDays> days, push to rebuild` (`day` when `idleDays` is 1) | Gone idle. Waits for a push.                                   |

### Slug Previews

| State         | Description                                             | When                                                                  |
| ------------- | ------------------------------------------------------- | --------------------------------------------------------------------- |
| `queued`      | `waiting for images of <sha7>`                          | Its images aren't all there yet.                                      |
| `in_progress` | `starting <sha7>`                                       | The deploy started.                                                   |
| `success`     | `deployed <sha7>`, with `https://<slug>.<domain>`       | It is healthy and routed.                                             |
| `success`     | `deployed <sha7>, <reason>`                             | As above, but an `afterHealthy` command failed. It still runs.        |
| `failure`     | a reason: see [Failure reasons](#failure-reasons)       | The deploy failed. The Preview is left stopped.                       |
| `failure`     | `invalid slug`                                          | Its payload or its Slug is wrong. Never deployed.                     |
| `failure`     | `images never arrived, dispatch again`                  | GHCR said an image is missing, an hour after the Deployment was made. |
| `inactive`    | `superseded by a newer deploy`                          | A newer Deployment of the same Slug is done.                          |
| `inactive`    | `evicted, dispatch again to rebuild`                    | Evicted to make room.                                                 |
| `inactive`    | `expired after <ttlHours> h, dispatch again to rebuild` | Its time to live ran out.                                             |

### Long-lived installations

| State         | Description                                                    | When                                                                                        |
| ------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `in_progress` | `starting <sha7>`, or `resetting to <sha7>`                    | The deploy, or the Reset, started.                                                          |
| `success`     | `deployed <sha7>`, or `reset to <sha7>`, with `https://<host>` | It is healthy. With `, <reason>` after it when an `afterHealthy` command failed.            |
| `failure`     | `invalid payload`                                              | Its payload is wrong. Never deployed.                                                       |
| `failure`     | `<reason>`                                                     | A first boot failed: its containers and the data volume it made are removed.                |
| `failure`     | `<reason>, rolled back to <sha7>`                              | An upgrade failed: the Snapshot is restored, and the previous success runs again.           |
| `failure`     | `<reason>, restore failed, stopped`                            | The Snapshot couldn't be restored. Everything is stopped, the database included.            |
| `failure`     | `<reason>, rollback failed, stopped`                           | There was no success to go back to, or its images didn't start. Everything is stopped.      |
| `failure`     | `an earlier restore didn't finish, stopped`                    | An earlier restore was cut short, so the agent won't touch the data. Everything is stopped. |
| `inactive`    | `superseded by a newer deploy`                                 | A newer Deployment of the environment came while it waited.                                 |

The agent writes no `queued` for an installation: its payload names its
images, so there is nothing to wait for. An installation whose Pangolin
resource isn't in place waits, and its Deployments are left as they are,
until it is. After a `stopped` failure, the installation stays stopped until
someone looks: see
[Restoring a Snapshot by hand](operations.md#restoring-a-snapshot-by-hand).

### Failure reasons

A failed step gives a short, fixed reason:

| Reason                                                                                              | Step                                                                                            |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `couldn't remove the previous Preview`                                                              | A Preview's `down` of what ran before.                                                          |
| `couldn't pull the images`                                                                          | `pull`. Often a private package the server has no GHCR token for, or a build the sweep deleted. |
| `<step> timed out`                                                                                  | Any step past its time limit, such as `pull timed out`.                                         |
| `<command> exited <code>`, `<command> timed out`                                                    | A lifecycle command, by its `name`.                                                             |
| `<command>: <message>`                                                                              | A secret the secrets lock can't give: see [secrets-workflow.md](secrets-workflow.md).           |
| `<command>: a secret is missing, see the agent's log`                                               | A fault of the agent's own while reading a secret, such as its age key.                         |
| `not up after 60 s`, `<service> not running after 60 s`, `<service> not healthy after 60 s`         | `up --wait`.                                                                                    |
| `health check timed out`, `health check failed (exited <code>)`                                     | The [health check](deploy-config.md#the-health-check).                                          |
| `health reports wrong commit <sha7>`, `health reports wrong commit (none)`                          | The health check's `commit` isn't the deployed commit.                                          |
| `Pangolin: host taken`                                                                              | A Preview's host is held by a resource the agent doesn't own.                                   |
| `Pangolin: couldn't create the resource`, with ` (HTTP <code>)` when Pangolin answered              | Routing a Preview.                                                                              |
| `couldn't create the data volume`                                                                   | An installation's first boot.                                                                   |
| `couldn't remove the interrupted first boot`, `couldn't remove the interrupted first boot's volume` | A first boot that a restart cut short, starting over.                                           |
| `couldn't stop the running version`                                                                 | An installation's upgrade.                                                                      |
| `couldn't take the Snapshot`, `couldn't clear the database`, `couldn't end the Reset`               | An installation's Snapshot or Reset.                                                            |
| `agent error, see the agent's log`                                                                  | Anything else.                                                                                  |

The time limits are in
[Limits and fixed values](how-it-works.md#limits-and-fixed-values), and what
to do about each reason in [Troubleshooting](operations.md#troubleshooting).

## Order and throughput

Each loop, the agent reads every app's Deployments, then runs every app's
upkeep: creating and marking Deployments, removing and tearing down
Previews, making and deleting resources. Then it runs **at most one
deploy**, across every app and pool, and sleeps 30 seconds. See
[The loop](how-it-works.md#the-loop).

Which deploy goes first:

1. An installation's, before any Preview's. Within an app, the config's first
   environment first: Edge's deploy goes before Production's, which waits for
   the next loop.
2. Then a Preview's. When both of an app's pools have one waiting, the PR
   pool and the Slug pool take turns, loop by loop.
3. Across apps, the turn passes to the next app, in the order the GitHub
   App's installation lists their repos, whenever more than one app has a
   deploy waiting. No app's stream of pushes holds another's back.

So with many Deployments waiting, each waits a few loops for its turn, and
a slow deploy, such as a long pull, holds the others back while it runs.

A deploy whose room in the cap counted on another Preview being removed, in
the same loop, waits when that removal fails:

```text
shop-pr-12: deploy 1a2b3c4 skipped: it counted on the Preview of PR 9 being gone
```

The agent reads each environment's Deployments newest first, 100 at a time,
and on most loops stops once it has read enough to plan. Its first loop, and
every 20th after it, about every 10 minutes, reads them all. So an old
Deployment that isn't settled yet is marked at most about 10 minutes late. It
reads no further back than 2000 Deployments of an environment, and says so:

```text
Read the newest 2000 preview Deployments and stopped there: older ones aren't planned for
```

When reading one pool's Deployments fails, only that pool waits for the next
loop:

```text
shop: Slug Previews: couldn't observe them, so they wait for the next loop: <error>
```
