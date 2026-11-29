# The images workflow

Every app's images are built by one reusable workflow in this repo:
[`.github/workflows/images.yml`](../.github/workflows/images.yml). An app repo
calls it from a workflow of its own, with its services and Dockerfiles. It runs
on GitHub-hosted runners, in the app's repo and with the app's `GITHUB_TOKEN`.
It never runs on the home server.

banki's caller is the worked example:
[images.yml](examples/banki/.github/workflows/images.yml).
`images-workflow.test.ts` checks it against the shared workflow and against
banki's [deploy config](deploy-config.md).

## What it does

| The app's event                       | What it does                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| A push to a same-repo pull request    | Builds each service for `linux/amd64` and pushes it tagged `pr-<N>` and `pr-<N>-<sha>`.    |
| A same-repo pull request closes       | Deletes the image versions of every closed pull request (see [Cleanup](#cleanup)).         |
| A push to `main`                      | Builds each service for each platform and pushes one manifest tagged `sha-<sha>`.          |
| The daily schedule, or a dispatch     | Deletes all but the ten newest `main` builds (see [The sweep](#the-sweep)).                |
| A fork's or Dependabot's pull request | Nothing. Its code would otherwise run on the home server, and its token can't push anyway. |

It only builds, and creates no Deployments. The agent creates a PR Preview's
Deployment itself, and waits for `pr-<N>-<sha>` before it deploys it. A Slug
Preview's and a long-lived installation's Deployments come from the app's own
workflows (see [the deploy config](deploy-config.md#previews)): for an
installation, a job after this one reads the images from its `digests` output. It never handles
`pull_request_target`, so a fork's code never runs with the app's token.

A re-run of a commit whose images are already pushed builds nothing. A rebuild
would get a new digest, move the tags to it, and leave the old version
untagged, where no cleanup finds it.

A `main` build runs each platform natively on its own runner (`ubuntu-latest`
for amd64, `ubuntu-24.04-arm` for arm64). It pushes each platform's image by
digest, then joins them into one manifest tagged `sha-<sha>`. Each image is
plain, with no provenance or SBOM, so a build is one index and one manifest per
platform. The workflow's `digests` output is each service's index digest, by
service name.

## Calling it

```yaml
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
    uses: dkomeza/dockolin/.github/workflows/images.yml@<full SHA of a Release> # vX.Y.Z
    permissions:
      contents: read
      packages: write
      pull-requests: read
    with:
      services: |
        { "app": { "image": "ghcr.io/dkomeza/pop", "dockerfile": "Dockerfile" } }
```

- **Pin a Release**, by the full SHA its tag points to, with the tag in a
  comment (see [Pinning a Release](#pinning-a-release)). A change here then
  reaches an app only when the app moves its pin.
- **The events**: these four, and no others. The workflow does nothing on any
  other event or pull request action, and on a push to any branch but `main`.
- **The concurrency**: a pull request's new push cancels its build in progress,
  and closing it cancels the build too, since cleanup runs after it anyway. A
  `main` build is never cancelled.
- **The permissions**: the most that any of the workflow's jobs asks for. Each
  job asks for only its own share.

## Pinning a Release

dockolin is versioned with release-please, as banki is. Every push to `main`
keeps one Release PR open, with the next version and its notes from the
commit titles since the last Release: while the version is below 1.0.0, a
`feat:` bumps the minor version and a `fix:` the patch. Merging that PR tags
`vX.Y.Z` and creates the GitHub Release, with its notes in
[CHANGELOG.md](../CHANGELOG.md).

An app pins the commit, not the tag, since a tag can be moved and a SHA
can't. To find a Release's commit:

```sh
gh api repos/dkomeza/dockolin/commits/v0.1.0 --jq .sha
```

Then pin it with the tag in a comment, so a reader sees which Release it is:

```yaml
uses: dkomeza/dockolin/.github/workflows/images.yml@<that SHA> # v0.1.0
```

To move an app to a newer Release, read its notes, then change both.

## Inputs

| Input       | Required | What it says                                                                                    |
| ----------- | -------- | ----------------------------------------------------------------------------------------------- |
| `services`  | yes      | The services to build, as a JSON object by service name. See below.                             |
| `platforms` | no       | A `main` build's platforms: `linux/amd64` (the default), or `linux/amd64,linux/arm64` for both. |

A pull request's build is always `linux/amd64` only: the home server is x86.
banki builds `main` for both platforms. Pop builds for `linux/amd64` only.

Each service:

| Field        | Required | What it says                                                                                            |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------- |
| `image`      | yes      | `ghcr.io/<owner>/<name>`, under the app repo's owner, with no tag. The same as in the deploy config.    |
| `dockerfile` | yes      | The Dockerfile's path in the repo.                                                                      |
| `context`    | no       | The build context's path in the repo. Default `.`.                                                      |
| `commit-arg` | no       | A build arg that gets the commit's SHA, such as banki's `COMMIT`, which the agent's health check reads. |

The service names are the deploy config's. Every run checks the inputs first,
and fails on an unknown field, a bad name, an image outside the owner's GHCR,
or two services that build one image.

## Build caches

Each build reads and writes the GitHub Actions cache, which belongs to the app
repo, so each app keeps its own. Within an app, each service's cache is scoped
by its package name, such as `banki-api`, and its arm64 builds by
`banki-api-arm64`. A pull request's build shares amd64's scope with `main`, so
its first build starts from `main`'s cache.

## Cleanup

When a pull request closes, cleanup lists every version of each service's
package and deletes each one that:

- has a `pr-<M>` or `pr-<M>-…` tag of a pull request `<M>` that's no longer
  open (this one included);
- has only `pr-…` and `sha-…` tags.

So it never deletes a `main` build, a Release's version or a Slug Preview's
`slug-…` images.

## The sweep

A `main` build is a version whose tags are all `sha-…`. The sweep keeps the
ten newest in each package and deletes the rest: each build's platform
manifests first, then its index. It never deletes a version with any other
tag, such as a Release's `v…` or `latest`, and never an untagged one.

Both cleanup and the sweep keep a version that GHCR refuses to delete: a
package's last tagged version, or a public version downloaded more than 5000
times. Both treat a version already deleted (HTTP 404) as done.

They run here, with the app's `GITHUB_TOKEN`, and not in the agent, because a
GitHub App's token can't delete GHCR packages ([github-app.md](github-app.md#ghcr-image-cleanup)).
The app repo has admin access to the packages that its own workflow first
published, which deleting needs. The packages must be owned by a user, as
dkomeza's are: the workflow calls the `users/<owner>/packages` endpoints.

## Access from app repos

This repo is private, so an app repo can call its workflow only once this
repo allows it: **Settings → Actions → General → Access → Accessible from
repositories owned by the user 'dkomeza'**. The same setting through the API:

```sh
gh api --method PUT repos/dkomeza/dockolin/actions/permissions/access -f access_level=user
```

Only dkomeza's own repos can then call it. They run it with their own token,
so it can push only to their own packages.
