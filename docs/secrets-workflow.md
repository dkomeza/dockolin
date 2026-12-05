# The secrets workflow

An app's seed secrets, such as its Preview User's Email and Password, are
GitHub Actions secrets of its own repo. Its deploy config names them in its
lifecycle phases' commands as `{ secret: NAME }` (see
[Lifecycle phases](deploy-config.md#lifecycle-phases)). The agent's GitHub
App can't read a secret's value, so a workflow relays them to the server,
encrypted: this repo's reusable
[`.github/workflows/secrets.yml`](../.github/workflows/secrets.yml), which
each app calls.

It encrypts each secret the deploy config names with
[age](https://age-encryption.org), to the home server's key, and writes the
result to `.dockolin/secrets.lock.yaml` in a pull request. The agent reads
the lock from the app's `main`, beside the config, and decrypts a value only
in memory, when a command needs it. No value is ever on the server's disk, in
the app's repo, or in a log.

banki's caller is the worked example:
[secrets.yml](examples/banki/.github/workflows/secrets.yml).
`secrets-workflow.test.ts` runs the workflow's steps, and checks that what it
encrypts, the agent's own code decrypts.

## What it does

| The app's event                                            | What it does                                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| A dispatch (Run workflow)                                  | Encrypts every secret the config names again: a rotation, or a new server key.                |
| A push to `main` that changes `deploy.yaml`                | Keeps each ciphertext the config still names, drops the rest, and encrypts only the new ones. |
| A push whose lock is for another recipient or another repo | Encrypts every secret again, for the recipient and repo it is given.                          |
| Anything else, or a lock that wouldn't change              | Nothing.                                                                                      |

A push starts from the lock on the branch of the secrets pull request when
one is open, so a rotation that isn't merged yet is kept, and from `main`'s
lock otherwise.

Then it opens a pull request titled `chore: update dockolin secrets` from
the branch `dockolin/secrets`, or updates the one already open. Its one
commit is `main` with the new lock. Merge it with the admin bypass, as you
merge a Release PR: the agent uses the new lock from its next deploy that
needs a secret. The pull request is opened with the app's `GITHUB_TOKEN`, so
it starts no other workflow, and the repo must let GitHub Actions open pull
requests: **Settings → Actions → General → Workflow permissions → Allow
GitHub Actions to create and approve pull requests**.

A secret the config names that the repo doesn't have fails the run, naming
it:

```text
Error: .dockolin/deploy.yaml names BANKI_EDGE_EMAIL, which isn't a secret of this repo: add it under Settings, Secrets and variables, Actions, and call the secrets workflow with secrets: inherit
```

It reads the config with the agent's own parser, from dockolin at the
workflow's commit, so a config the agent would refuse fails the run too. It
checks out dockolin from GitHub's `job.workflow_repository` and
`job.workflow_sha`: it stops when either is empty, and when the checkout
isn't at that commit, before any step sees a secret. It masks every value
with `::add-mask::` before it prints anything, and prints only names.

## Calling it

```yaml
on:
  push:
    branches: [main]
    paths: [.dockolin/deploy.yaml]
  workflow_dispatch:

concurrency:
  group: dockolin-secrets
  cancel-in-progress: false

permissions: {}

jobs:
  secrets:
    uses: dkomeza/dockolin/.github/workflows/secrets.yml@<full SHA of a Release> # vX.Y.Z
    permissions:
      contents: write
      pull-requests: write
    with:
      recipient: age1…
    secrets: inherit
```

- **Pin a Release**, by the full SHA its tag points to, with the tag in a
  comment, as for the images workflow (see
  [Pinning a Release](images-workflow.md#pinning-a-release)). The workflow
  checks out dockolin at that same commit for its parser and its
  encryption.
- **`recipient`**, the only input: the server's age recipient, which
  `bootstrap` prints, and the agent logs on start. It isn't a secret: it can
  only encrypt.
- **`secrets: inherit`** hands the workflow every secret of the repo. It
  reads only the ones the config names.
- **The concurrency**: one run at a time, never cancelled, since every run
  moves the same branch.
- **The permissions**: `contents: write` for the branch and its commit, and
  `pull-requests: write` for the pull request.

## The lock

`.dockolin/secrets.lock.yaml`, on the app's `main`:

```yaml
# dockolin's secrets lock: …
version: 1
repoId: 123456789
recipient: age1…
secrets:
  BANKI_PREVIEW_EMAIL: |
    -----BEGIN AGE ENCRYPTED FILE-----
    …
    -----END AGE ENCRYPTED FILE-----
```

- `repoId` is the app repo's numeric ID, and `recipient` the key it was
  encrypted to. A push encrypts everything again when either isn't this
  run's, and the agent refuses a lock of another repo.
- Each entry is one secret, by its name, ASCII-armored. Its plaintext is
  `{"v":1,"repoId":…,"name":"…","value":"…"}`: the value, bound to the
  repo's numeric ID and the secret's name. The agent refuses a ciphertext
  bound to another repo or another name, so one copied from another repo's
  lock, or moved to another name, is useless.

Don't edit it by hand: run the workflow again.

## What the agent does with it

When a deploy runs a command that names a secret, the agent reads the lock
at the commit it read the config at, decrypts that one value with the
server's key, and hands it to the command (on stdin, where it should go). A
deploy that can't get a secret fails, and its Deployment says why:

| The lock                                   | The Deployment's status                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Missing, or without the secret             | `setup: BANKI_PREVIEW_PASSWORD isn't in .dockolin/secrets.lock.yaml: run the secrets workflow`                                 |
| Encrypted to another key                   | `setup: .dockolin/secrets.lock.yaml is encrypted to another key: run the secrets workflow with this server's recipient, age1…` |
| Another repo's                             | `setup: .dockolin/secrets.lock.yaml is repo 1's, not this repo's (2): run the secrets workflow`                                |
| A ciphertext bound to another repo or name | `setup: BANKI_PREVIEW_PASSWORD in .dockolin/secrets.lock.yaml was encrypted as repo 1's OTHER, not repo 2's …`                 |

A deploy that names no secret never reads the lock. When `main` moves, the
agent also logs once when the lock is missing, refused, or lacks a secret
the config names.

## The server's key

`bootstrap` makes the key pair once, keeps the private key in the secrets
directory as `age-key`, which `agent.compose.yaml` hands the agent as a
compose secret, and prints the recipient. Running `bootstrap` again keeps the
key and prints its recipient again.

To rotate it:

1. On the server, move the old key aside and make a new one, then restart the
   agent so it reads the new file:

   ```sh
   dir="${DOCKOLIN_SECRETS:-$HOME/.config/dockolin}"
   mv "$dir/age-key" "$dir/age-key.old"
   ./bootstrap
   docker compose -f agent.compose.yaml up -d --force-recreate
   ```

2. In each app, set the new recipient in its caller, merge that, run its
   secrets workflow by hand, and merge its pull request. Until then, the
   app's deploys that need a secret fail, saying the lock is encrypted to
   another key.
3. Delete `age-key.old`.

To rotate one secret's value, change it in the app's repo settings, then run
the app's secrets workflow by hand and merge its pull request.
