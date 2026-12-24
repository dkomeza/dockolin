# The images workflow

Every app's images are built by one reusable workflow in the agent repo:
[`.github/workflows/images.yml`](../.github/workflows/images.yml). An app repo
calls it from a workflow of its own, with its services and Dockerfiles. It runs
in the app's repo and with the app's `GITHUB_TOKEN`, on GitHub-hosted runners
unless the app names [runners of its own](#self-hosted-runners). The agent
never builds app code.

The worked example is banki's caller,
[images.yml](examples/banki/.github/workflows/images.yml).
`images-workflow.test.ts` checks it against the shared workflow and against
banki's [deploy config](examples/banki/.dockolin/deploy.yaml).

## What it does

| The app's event                                        | What it does                                                                            |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| A same-repo pull request is opened, pushed or reopened | Builds each service for `linux/amd64` and pushes it tagged `pr-<N>` and `pr-<N>-<sha>`. |
| A same-repo pull request closes                        | Deletes the image versions of every closed pull request (see [Cleanup](#cleanup)).      |
| A push to `main`                                       | Builds each service for each platform and pushes one manifest tagged `sha-<sha>`.       |
| The daily schedule, or a dispatch                      | Deletes all but the ten newest `main` builds (see [The sweep](#the-sweep)).             |
| A fork's or Dependabot's pull request                  | Nothing. Its code would otherwise run on your server, and its token can't push anyway.  |
| A push to any other branch, or any other event         | Nothing.                                                                                |

`<sha>` is always the full 40-character commit SHA. A pull request's build
checks out and tags the pull request's head commit, not the merge commit the
event points at, so the image holds exactly what its tag names.

It only builds, and creates no Deployments:

- The agent creates each PR Preview's Deployment itself, and waits for
  `pr-<N>-<sha>` of every service before it deploys it.
- A Slug Preview's images (`slug-<slug>-<sha>`) are not built by this workflow.
  The app's own Slug workflow builds and pushes them, then creates the
  Deployment.
- A long-lived installation's Deployment comes from a job of the app's own,
  after this one, that reads the images from the workflow's `digests` output.

[Deployments](deployments.md) has the payloads and example workflows for each.

The workflow never handles `pull_request_target`, so a fork's code never runs
with the app's token.

A re-run of a commit whose images are already pushed builds nothing. A rebuild
would get a new digest, move the tags to it, and leave the old version
untagged, where no cleanup finds it. The check is a
`docker buildx imagetools inspect` of `pr-<N>-<sha>` or `sha-<sha>`; when it
fails for any reason, the job builds, since a needless rebuild is the safe
side.

A `main` build runs each platform natively on its own runner (`build-runner`,
by default `ubuntu-latest`, for amd64, and `ubuntu-24.04-arm` for arm64). It pushes each platform's image by
digest, then a `merge` job joins them into one manifest tagged `sha-<sha>`. The
merge fails when a platform's image is missing, or when the manifest's
platforms aren't the ones asked for. Each image is plain, with no provenance or
SBOM, so a build is one index and one manifest per platform. Every image gets
the labels `org.opencontainers.image.source` (the app repo's URL) and
`org.opencontainers.image.revision` (the commit). A pull request's image also gets
`dockolin.pull-request` (its number), so its digest is never the same as a
`main` build's or another pull request's.

### The `digests` output

On a push to `main`, the workflow's `digests` output is each service's
`sha-<sha>` index digest, as a JSON object by service name:

```json
{ "api": "sha256:…", "web": "sha256:…" }
```

On every other event it is empty. A job that creates a long-lived
installation's Deployment reads it with `needs: images` and
`fromJSON(needs.images.outputs.digests)`, and runs only on a push to `main`.
[Long-lived installations](deployments.md#long-lived-installations) has the
complete job.

### Jobs and timeouts

| Job       | Runs on                                        | Timeout | Permissions                              |
| --------- | ---------------------------------------------- | ------- | ---------------------------------------- |
| `plan`    | every event                                    | 5 min   | none                                     |
| `pr`      | a same-repo pull request's push                | 20 min  | `contents: read`, `packages: write`      |
| `cleanup` | a same-repo pull request closing               | 20 min  | `packages: write`, `pull-requests: read` |
| `main`    | a push to `main`, one per service and platform | 20 min  | `contents: read`, `packages: write`      |
| `merge`   | after `main`                                   | 10 min  | `packages: write`                        |
| `sweep`   | the schedule, or a dispatch                    | 20 min  | `packages: write`                        |

`plan` checks the inputs on every event, so a typo fails loudly even on a run
that does nothing else. It logs which mode the run is in, such as
`This run: pr`, or why it does nothing, such as
`A fork's or Dependabot's pull request: nothing is built or deleted`.

## Calling it

Add a workflow such as `.github/workflows/images.yml` to the app repo. For the
running example, `you/shop` with one service `web`:

```yaml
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

With two services, such as `api` and `web`:

```yaml
services: |
  {
    "api": { "image": "ghcr.io/you/shop-api", "dockerfile": "apps/api/Dockerfile", "commit-arg": "COMMIT" },
    "web": { "image": "ghcr.io/you/shop-web", "dockerfile": "apps/web/Dockerfile" }
  }
```

- **`uses:` names your fork**, `you/dockolin`, the same repo the agent
  updates itself from. The images workflow takes no secrets, so it would work
  from any public copy of dockolin. The
  [secrets workflow](secrets-workflow.md#calling-it) passes the app's secrets
  with `secrets: inherit`, which GitHub allows only within one owner, so your
  fork must be under the same account as the app repos. Call both from it, at
  the same pin.
- **Pin a Release**, by the full SHA its tag points to, with the tag in a
  comment (see [Pinning a Release](#pinning-a-release)). A change to the
  workflow then reaches an app only when the app moves its pin.
- **The events**: these four, and no others. The workflow does nothing on any
  other event or pull request action, and on a push to any branch but `main`.
  The app repo's default branch must be `main`: the workflow builds
  `refs/heads/main` only, and the name isn't configurable.
- **The schedule** runs the sweep. Any daily time works.
- **The concurrency**: a pull request's new push cancels its build in progress,
  and closing it cancels the build too, since cleanup runs after it anyway. A
  `main` build is never cancelled, and only a re-run of the same commit waits
  for another.
- **The permissions**: the most that any of the workflow's jobs asks for (see
  [Jobs and timeouts](#jobs-and-timeouts)). Each job asks for only its own
  share. `permissions: {}` at the top leaves the rest of the workflow with
  none.

If the app repo's Actions settings limit which actions and reusable workflows
it may use, allow your fork's.

To check it works, push a branch and open a pull request. The run's `plan` job
logs `This run: pr`, and each `build (<service>)` job pushes
`ghcr.io/you/shop:pr-<N>-<sha>`. The first push creates each package on GHCR,
private: make each one public, or give the server a GHCR token that can read
it (see [Private images](server-setup.md#private-images)). Until then the
agent logs `GHCR token for <repository>: HTTP 401. Is the package public? For a private one, set ghcr-token with bootstrap`.

## Pinning a Release

dockolin is versioned with release-please. Every push to upstream's `main`
(`dkomeza/dockolin`) keeps one Release PR open, with the next version and its
notes from the commit titles since the last Release. Merging that PR tags
`vX.Y.Z` and creates the GitHub Release, with its notes in
[CHANGELOG.md](../CHANGELOG.md). dockolin is at 1.x: a `fix:` bumps the patch
version, a `feat:` the minor and a breaking change the major (see
[Releases](development.md#releases)).

An app pins the commit, not the tag, since a tag can be moved and a SHA
can't. To find a Release's commit:

```sh
gh api repos/dkomeza/dockolin/commits/vX.Y.Z --jq .sha
```

The commit must be on your fork's `main`, since `uses:` reads it from your
fork: sync the fork first (see
[1. Fork dockolin](server-setup.md#1-fork-dockolin)). To check, this prints
`identical` or `ahead` when `main` holds the commit:

```sh
gh api repos/you/dockolin/compare/<that SHA>...main --jq .status
```

Then pin it with the tag in a comment, so a reader sees which Release it is:

```yaml
uses: you/dockolin/.github/workflows/images.yml@<that SHA> # vX.Y.Z
```

If you change the workflows in your fork, pin a commit of your fork's `main`
the same way, with a comment that says what it is.

To move an app to a newer Release, read its notes, then change both the SHA
and the comment.

## Inputs

| Input          | Required | What it says                                                                                    |
| -------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `services`     | yes      | The services to build, as a JSON object by service name. See below.                             |
| `platforms`    | no       | A `main` build's platforms: `linux/amd64` (the default), or `linux/amd64,linux/arm64` for both. |
| `runner`       | no       | The `runs-on` label of `plan`, `cleanup`, `merge` and `sweep`. Default `ubuntu-latest`.         |
| `build-runner` | no       | The `runs-on` label of `pr` and of `main`'s linux/amd64 builds. Default `ubuntu-latest`.        |

`platforms` takes exactly those two sets. Spaces, order and repeats don't
matter: `linux/arm64, linux/amd64` is the same as `linux/amd64,linux/arm64`.
An arm64 build runs on GitHub's `ubuntu-24.04-arm` hosted runner, so your repo
must be able to use it.

A pull request's build is always `linux/amd64` only, whatever `platforms`
says. The agent deploys PR Previews from those images, so it needs an x86_64
server for them. An arm64 server needs a change to the workflow.

Each service:

| Field        | Required | What it says                                                                                                            |
| ------------ | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `image`      | yes      | `ghcr.io/<owner>/<name>`, with no tag. `<owner>` is the app repo's owner, lowercased. The same as in the deploy config. |
| `dockerfile` | yes      | The Dockerfile's path in the repo.                                                                                      |
| `context`    | no       | The build context's path in the repo. Default `.`.                                                                      |
| `commit-arg` | no       | A build arg that gets the commit's full SHA, such as `COMMIT`. See below.                                               |

The service names are the deploy config's. Every service in the deploy
config needs an entry here, with the same image: the agent waits for every
service's image before it deploys a PR Preview. The workflow takes only a
one-segment name after the owner, such as `ghcr.io/you/shop-api`, though the
deploy config would take more.

`commit-arg` is how an image can report its own commit: with `health.commit`
set, the agent's [health check](deploy-config.md#the-health-check) reads that
JSON field from the health command's output and compares it with the deployed
commit. The Dockerfile declares it (`ARG COMMIT`) and passes it on, for
example as an environment variable the app serves on its health route.

### Self-hosted runners

`runner` and `build-runner` move the workflow onto runners of the app's own,
for example when the app's account can't use GitHub-hosted runners. Each is
one label, such as `pop-small` and `pop-large`; leave them out for
`ubuntu-latest`. A caller can pick at run time with a repository variable:

```yaml
with:
  runner: ${{ vars.RUNNER && format('{0}-small', vars.RUNNER) || 'ubuntu-latest' }}
  build-runner: ${{ vars.RUNNER && format('{0}-large', vars.RUNNER) || 'ubuntu-latest' }}
```

A self-hosted runner needs Docker with Buildx, `git`, `jq` and `gh`. Builds
are linux/amd64, so `build-runner` must be an x86_64 machine; arm64 builds stay
on GitHub's `ubuntu-24.04-arm`. A same-repo pull request's code builds on
`build-runner`, so keep it apart from anything it shouldn't reach. Forks and
Dependabot still build nothing.

On a self-hosted runner, a build skips the GitHub Actions cache, which
restores far more slowly there than a rebuild takes. Instead every build
uses one `docker-container` Buildx builder named `dockolin`, which the job
leaves running, so its layer cache stays on the machine for the next build.
(The plain `docker` driver can't push `main`'s images by digest.) Every
`build-runner` that shares one Docker daemon must run as the same user, so they
find the same builder. To start over with an empty cache, run
`docker buildx rm dockolin` on the machine. `merge` and `sweep` use the Docker
daemon's own builder there, since `imagetools` builds nothing.

### Input errors

Every run checks the inputs first, in the `plan` job. It checks `services`
first, with one annotation per problem it finds there, and `platforms` only
once `services` is right:

| Error                                                                                                   | Cause                                                                                          |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `services isn't a JSON object`                                                                          | `services` doesn't parse, or isn't an object.                                                  |
| `services names no service`                                                                             | `services` is `{}`.                                                                            |
| `services.<service>: is not a service name: a lowercase letter, then lowercase letters, digits, _ or -` | The name doesn't match `^[a-z][a-z0-9_-]{0,30}$`.                                              |
| `services.<service>: is not an object`                                                                  |                                                                                                |
| `services.<service>: <field> is unknown`                                                                | A field other than `image`, `dockerfile`, `context` and `commit-arg`.                          |
| `services.<service>: image must be ghcr.io/<owner>/<name>, with no tag`                                 | The image is elsewhere, under another owner, has a tag, or its name has more than one segment. |
| `services.<service>: dockerfile must be a path`                                                         | Missing or empty.                                                                              |
| `services.<service>: context must be a path`                                                            | Given, but empty.                                                                              |
| `services.<service>: commit-arg must be a build arg name`                                               | Doesn't match `^[A-Za-z_][A-Za-z0-9_]*$`.                                                      |
| `services: more than one service builds <image>`                                                        | Two services share one image.                                                                  |
| `platforms must be linux/amd64, or linux/amd64,linux/arm64, not <platforms>`                            |                                                                                                |
| `build-runner must name a runner`                                                                       | `build-runner` is empty.                                                                       |

## Build caches

On a GitHub-hosted runner, each build reads and writes the GitHub Actions cache, which belongs to the app
repo, so each app keeps its own. Within an app, each service's cache is scoped
by its package name, such as `shop-api`, and its arm64 builds by
`shop-api-arm64`. A pull request's build shares amd64's scope with `main`, so
its first build starts from `main`'s cache.

## Cleanup

When a pull request closes, cleanup lists the repo's open pull requests, then
every version of each service's package, and deletes each version that:

- has a `pr-<M>` or `pr-<M>-…` tag of a pull request `<M>` that's no longer
  open (this one included);
- has only `pr-…` and `sha-…` tags.

So it never deletes a `main` build, a version with any other tag (such as a
Release's `v…`), or a Slug Preview's `slug-…` images. This workflow never
deletes Slug images: the app's own workflows own them.

## The sweep

A `main` build is a version whose tags are all `sha-…`. The sweep keeps the
ten newest in each package, by creation time, and deletes the rest: each
build's platform manifests first, then its index. A platform manifest that's
already gone is skipped, and its index is still deleted. It never deletes a version
with any other tag, such as a Release's `v…` or `latest`, and never an
untagged one, such as the leftovers of a failed `merge`.

The sweep runs on the caller's schedule and on a manual dispatch:

```sh
gh workflow run images.yml --repo you/shop
```

Both cleanup and the sweep keep a version that GHCR refuses to delete: a
package's last tagged version, or a public version downloaded more than 5000
times. They log `<package>: kept version <id>, GHCR won't delete it`. Both
treat a version already deleted (HTTP 404) as done, and a package that doesn't
exist yet as nothing to delete (`<package>: no package, nothing to delete`).
Any other error fails the run.

They run here, with the app's `GITHUB_TOKEN`, and not in the agent, because a
GitHub App's token can't delete GHCR packages
([github-app.md](github-app.md#ghcr-image-cleanup)). The app repo has admin
access to the packages that its own workflow first published, which deleting
needs.

The packages must be owned by a user account: cleanup and the sweep call the
`users/<owner>/packages` endpoints. For an app repo owned by an organization,
the builds work, but cleanup and the sweep find no package under that name and
delete nothing, so old images pile up until you delete them by hand.

## Access from app repos

The images workflow runs in the caller's repo, with the caller's own token, so
it can push only to the caller's own packages: that is why each image must be
under the app repo's owner.

A fork of public dockolin is public too, so any repo can call its workflows,
public or private, unless the caller's Actions settings forbid reusable
workflows from other repos. A private repo's reusable workflows can be called
only from private repos of the same owner, and only once its Actions settings
allow that access, so a private copy of dockolin can't serve a public app.
