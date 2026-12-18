# The secrets workflow

An app's seed secrets, such as the email and password of a first user its
Previews create, are GitHub Actions secrets of its own repo. Its deploy
config names them in its lifecycle phases' commands as `{ secret: NAME }`
(see [Secrets](deploy-config.md#secrets)). The agent's GitHub App can't read
a secret's value, so a workflow relays them to the server, encrypted:
dockolin's reusable
[`.github/workflows/secrets.yml`](../.github/workflows/secrets.yml), which
each app calls from a workflow of its own.

It encrypts each secret the deploy config names with
[age](https://age-encryption.org), to the server's key, and writes the result
to `.dockolin/secrets.lock.yaml` in a pull request. The agent reads the lock
from the app's `main`, beside the config, and decrypts a value only in
memory, when a command needs it. No value is ever on the server's disk, in
the app's repo, or in the workflow's log.

The workflow runs in the app's repo and with the app's `GITHUB_TOKEN`, on a
GitHub-hosted runner unless the app names one of its own (`runner`). The
agent never runs it.

banki's caller is the worked example:
[secrets.yml](examples/banki/.github/workflows/secrets.yml). It calls
`dkomeza/dockolin`; yours calls your fork (see [Calling it](#calling-it)).
`secrets-workflow.test.ts` runs the workflow's steps, and checks that what it
encrypts, the agent's own code decrypts.

## What it does

| The app's event                                                         | What it does                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| A dispatch (Run workflow)                                               | Encrypts every secret the config names again, whatever the lock holds: a rotation, or a new server key.            |
| A push to `main`                                                        | Keeps each ciphertext the config still names, drops the rest, and encrypts only the new names.                     |
| A push to `main` whose lock is another repo's, or for another recipient | Encrypts every secret again, for this repo and the recipient it is given.                                          |
| A push to `main` whose lock the workflow refuses                        | Encrypts every secret again, with a warning that says why the lock was refused.                                    |
| A push to any other branch, or any other event                          | Nothing.                                                                                                           |
| A run whose lock wouldn't change                                        | Nothing: it prints `.dockolin/secrets.lock.yaml on main wouldn't change` (or `on the open pull request's branch`). |

The caller in [Calling it](#calling-it) runs on pushes to `main` that change
`.dockolin/deploy.yaml` only, so a push that doesn't touch the config never
starts it.

Whatever started it, the workflow reads the config and the lock from `main`,
never from the branch that triggered the run: the agent reads only `main`.
A run starts from the lock on the branch of the secrets pull request when
one is open, so a rotation that isn't merged yet is kept, and from `main`'s
lock otherwise.

A config that names no secret, with no lock to change, writes nothing. A
config that no longer names any secret writes a lock with `secrets: {}`.

### The pull request

When the lock changes, the workflow makes one commit, `main` with the new
lock and nothing else, on the branch `dockolin/secrets`. It opens a pull
request titled `chore: update dockolin secrets` from it into `main`, or
updates the one already open. The pull request's body lists the names it
encrypted, kept and dropped, against `main`'s lock, and links the run. The
agent uses the new lock from its first deploy after the merge that needs a
secret.

The pull request is opened with the app's `GITHUB_TOKEN`, so GitHub starts no
workflow on it, and its required status checks, if the branch has any, never
report. Merge it however your branch protection allows: normally when `main`
requires no checks, or with a bypass when it does. Two settings of the app's
repo are needed:

- **Settings → Actions → General → Workflow permissions → Allow GitHub
  Actions to create and approve pull requests**, or the workflow can't open
  the pull request.
- Its default branch must be `main`. The workflow checks out `main` and opens
  its pull request against `main`, and the agent reads only `main`.

### When a run fails

Every error is a `::error::` line in the run's log, and none holds a value.

| The error                                                                                                                                                                                          | What to do                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.dockolin/deploy.yaml names SHOP_PREVIEW_PASSWORD, which isn't a secret of this repo: add it under Settings, Secrets and variables, Actions, and call the secrets workflow with secrets: inherit` | Add the secret. A secret that exists but is empty counts as missing. Check the caller has `secrets: inherit`.                                    |
| `the recipient "…" isn't an age recipient, age1…: pass the one the server's bootstrap printed`                                                                                                     | Set `recipient` in the caller to the server's recipient (see [The server's key](#the-servers-key)).                                              |
| `main has no .dockolin/deploy.yaml`                                                                                                                                                                | Merge the deploy config first.                                                                                                                   |
| `.dockolin/deploy.yaml is refused: …`                                                                                                                                                              | The agent would refuse the config too. Fix what the message names (see [The config](deploy-config.md#the-config)).                               |
| `GitHub gave no job.workflow_repository or job.workflow_sha, so this run can't tell which dockolin to run`, or `dockolin/ is at …, not …, this workflow's commit`                                  | The run can't prove which dockolin it runs, so it stops before any step sees a secret. Run it again; if it persists, check the caller's `uses:`. |

It reads the config with the agent's own parser, from dockolin at the
workflow's commit. It checks out that dockolin from GitHub's
`job.workflow_repository` at `job.workflow_sha`, so a caller of your fork runs
your fork's code, and it checks that the checkout is at that very commit. It
masks every value, and each line of a multi-line value, with `::add-mask::`
before it prints anything, and prints only names:

```text
This run: update
Starting from the lock on main
Encrypted: SHOP_PREVIEW_EMAIL, SHOP_PREVIEW_PASSWORD
```

## Calling it

Add a workflow to the app's repo, such as `.github/workflows/secrets.yml`:

```yaml
name: Secrets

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
    uses: you/dockolin/.github/workflows/secrets.yml@<full SHA of a Release> # vX.Y.Z
    permissions:
      contents: write
      pull-requests: write
    with:
      recipient: age1…
    secrets: inherit
```

- **`uses:` names your fork of dockolin**, `you/dockolin`, under the same
  owner as the app repos. GitHub passes secrets with `secrets: inherit` only
  to a reusable workflow of the same owner (the same organization or
  enterprise), and this workflow takes no secret any other way. A caller of
  another owner's dockolin gets no secrets, and every run fails saying the
  config names a secret this repo doesn't have. See
  [Setting up the server](server-setup.md#1-fork-dockolin) for the fork.
- **Pin a Release**, by the full SHA its tag points to, with the tag in a
  comment, as for the images workflow (see
  [Pinning a Release](images-workflow.md#pinning-a-release)):

  ```sh
  gh api repos/dkomeza/dockolin/commits/vX.Y.Z --jq .sha
  ```

  The commit must be on your fork's `main`: sync the fork first. The
  workflow checks out dockolin at that same commit for its parser and its
  encryption.

- **`recipient`**, required: the server's age recipient, `age1…`, which
  `bootstrap` prints and the agent logs on start. It isn't a secret: it can
  only encrypt.
- **`runner`**, optional: the `runs-on` label of the `lock` job, by default
  `ubuntu-latest`. A self-hosted runner needs `git`, `jq` and `gh`; the job
  installs Bun itself. The secrets' values pass through that machine's memory,
  so trust it as you trust the repo's secrets.
- **`secrets: inherit`** is the only way to hand the workflow the secrets. It
  hands over every secret the repo can see, its organization's included; the
  workflow reads only the ones the config names.
- **The concurrency**: one run at a time, never cancelled, since every run
  moves the same branch.
- **The permissions**: `contents: write` for the branch and its commit, and
  `pull-requests: write` for the pull request. The workflow's one job, `lock`,
  has a 10-minute timeout.

Then add each secret the config names under **Settings → Secrets and
variables → Actions**, and run the workflow once by hand (**Actions →
Secrets → Run workflow**). Check that it worked: the run ends green, a pull
request titled `chore: update dockolin secrets` is open, and its body lists
every name under Encrypted. Merge it.

## The lock

`.dockolin/secrets.lock.yaml`, on the app's `main`:

```yaml
# dockolin's secrets lock: each GitHub Actions secret that .dockolin/deploy.yaml
# names, encrypted with age to the server's key. Written by dockolin's secrets
# workflow: run it again rather than editing this file.
version: 1
repoId: 123456789
recipient: age1…
secrets:
  SHOP_PREVIEW_EMAIL: |
    -----BEGIN AGE ENCRYPTED FILE-----
    …
    -----END AGE ENCRYPTED FILE-----
  SHOP_PREVIEW_PASSWORD: |
    -----BEGIN AGE ENCRYPTED FILE-----
    …
    -----END AGE ENCRYPTED FILE-----
```

- `version` is `1`, the only one the agent reads.
- `repoId` is the app repo's numeric ID, and `recipient` the key it was
  encrypted to. A push encrypts everything again when either isn't this
  run's, and the agent refuses a lock of another repo.
- `secrets` maps each secret's name to its ASCII-armored ciphertext, sorted by
  name, so a lock that doesn't change writes the same bytes. A name is
  uppercase letters, digits and `_`, not starting with a digit.
- Each plaintext is `{"v":1,"repoId":…,"name":"…","value":"…"}`: the value,
  bound to the repo's numeric ID and the secret's name. The agent refuses a
  ciphertext bound to another repo or another name, so one copied from
  another repo's lock, or moved to another name, is useless.

The agent refuses a lock with any other key, another `version`, a `repoId`
that isn't a positive integer, a `recipient` that isn't an age recipient, or
an entry that isn't an armored age ciphertext. The workflow refuses the same
lock, and encrypts every secret again in its place, with a warning.

Don't edit it by hand: run the workflow again.

## What the agent does with it

When it reads a new `main` of an app whose config names a secret, the agent
reads the lock at that same commit. When the lock is missing, refused, or
lacks a name the config uses, it logs it then, and deploys the app anyway:

```text
shop: .dockolin/secrets.lock.yaml at main 1a2b3c4 lacks SHOP_PREVIEW_PASSWORD, which its config names: run the secrets workflow
```

The other two forms are `shop: main 1a2b3c4 has no .dockolin/secrets.lock.yaml, which the secrets its config names come from: run the secrets workflow`
and `shop: .dockolin/secrets.lock.yaml at main 1a2b3c4 is refused: …: run the secrets workflow`.

When a deploy runs a command that names a secret, the agent decrypts that one
value with the server's key, at that moment, and hands it to the command: as
an argument, on stdin, or as an environment variable of its container, as the
config says. Stdin or an environment variable is where a real secret should
go: an argument shows in the container's command line. A deploy that
can't get a secret fails at that command. Its Deployment's failure starts
`<command name>: <why>` (a long-lived installation's adds what happened next,
such as `, rolled back to 1a2b3c4`), cut at 140 characters, GitHub's limit,
and the agent's log has the whole line, prefixed with the project, such as
`shop-pr-12 setup: …`. The command's name is its `name` in the config, or
`<phase> <n>`, such as `firstBoot 1`.

| The lock                                   | Why the command failed                                                                                                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing, or without the secret             | `SHOP_PREVIEW_PASSWORD isn't in .dockolin/secrets.lock.yaml: run the secrets workflow`                                                                   |
| Refused                                    | `.dockolin/secrets.lock.yaml is refused: <why>: run the secrets workflow`                                                                                |
| Another repo's                             | `.dockolin/secrets.lock.yaml is repo 111's, not this repo's (222): run the secrets workflow`                                                             |
| Encrypted to another key                   | `.dockolin/secrets.lock.yaml is encrypted to another key: run the secrets workflow with this server's recipient, age1…`                                  |
| A ciphertext that won't decrypt            | `couldn't decrypt SHOP_PREVIEW_PASSWORD in .dockolin/secrets.lock.yaml: <error>: run the secrets workflow`                                               |
| A ciphertext that isn't a dockolin secret  | `SHOP_PREVIEW_PASSWORD in .dockolin/secrets.lock.yaml isn't a dockolin secret: run the secrets workflow`                                                 |
| A ciphertext bound to another repo or name | `SHOP_PREVIEW_PASSWORD in .dockolin/secrets.lock.yaml was encrypted as repo 111's OTHER, not repo 222's SHOP_PREVIEW_PASSWORD: run the secrets workflow` |

When the server's own key can't be read, the failure reads
`<command name>: a secret is missing, see the agent's log`, and the log says
what is wrong with `age-key`.

A command that names no secret never decrypts anything. A secret rotated in
the app's repo applies from the first deploy after its pull request is
merged.

## The server's key

`bootstrap` makes the key pair once, keeps the private key in the secrets
directory as `age-key` (mode 0600), which `agent.compose.yaml` hands the
agent as a compose secret, and prints the recipient:

```text
Made the age key, /home/you/.config/dockolin/age-key. Each app's secrets workflow encrypts to its recipient:
  age1…
```

Running `bootstrap` again keeps the key and prints its recipient again
("Kept the age key, …"). The agent logs it on every start:

```text
This server's age recipient, which each app's secrets workflow encrypts to: age1…
```

The private key never leaves the server, and no step prints it. See
[The secrets directory](server-setup.md#the-secrets-directory) for the other
files beside it.

### Rotating the server's key

1. On the server, as the user who ran `bootstrap` the first time, from the
   clone, move the old key aside, make a new one, and recreate the agent so
   it reads the new file:

   ```sh
   dir="${DOCKOLIN_SECRETS:-$HOME/.config/dockolin}"
   mv "$dir/age-key" "$dir/age-key.old"
   ./bootstrap
   docker compose -f agent.compose.yaml up -d --force-recreate
   ```

   `bootstrap` asks every prompt again: Enter keeps each current value. The
   new file is a new inode, which the running container doesn't see, so the
   agent needs `--force-recreate`. Check its log for the new recipient.

2. In each app, set the new recipient in its caller, merge that, run its
   secrets workflow by hand, and merge its pull request. Until then, the
   app's deploys that need a secret fail, saying the lock is encrypted to
   another key.
3. Delete `age-key.old`.

### Rotating one secret

Change the secret under the app repo's **Settings → Secrets and variables →
Actions**, run the app's secrets workflow by hand, and merge its pull
request. A dispatch encrypts every secret again, so the pull request lists
them all under Encrypted.
