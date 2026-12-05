# The agent's GitHub App

The agent calls GitHub as a private GitHub App that you register on your own
account, not with a personal access token (PAT). For each repo it reads,
the app repos and the agent repo it updates itself from (your fork,
`you/dockolin`), it gets an installation token that:

- covers only that one repo;
- carries only the App's permissions, listed below;
- expires after an hour.

The App's private key lives only on your server, in the agent's secrets
directory (`0700`, every file `0600`). It never goes into GitHub Actions or
any repo.

The App does two jobs. Its tokens are how the agent reads and writes GitHub.
Its installation is the list of apps: every repo the App is installed on is
an app when its `main` has a deploy config (see
[Which apps the agent deploys](deploy-config.md#which-apps-the-agent-deploys)).

## Permissions

The App asks for the fewest permissions the agent needs. All of them are
repository permissions. It has no account or organization permissions.

| Permission    | Access         | Why                                                                                                                                                               |
| ------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployments   | Read and write | Reads the Deployments it plans from, creates PR Previews' Deployments, sets statuses.                                                                             |
| Pull requests | Read-only      | Lists the open PRs.                                                                                                                                               |
| Contents      | Read-only      | Reads each app's `main`: its commit, its deploy config, its templates and its secrets lock, all at that commit. Fetches the agent repo's `main` to update itself. |
| Metadata      | Read-only      | Required by GitHub for every App. Lists the repos the App is installed on.                                                                                        |

It has no Packages permission, because GitHub Apps can't have one (see
[GHCR image cleanup](#ghcr-image-cleanup)). Its installation token can't
read a private GHCR package either: GHCR takes the token, but answers 403 for
the package's manifest, whether the token is limited to the package's repo or
not. So the agent reads public packages anonymously, and private ones with a
separate GHCR token, a personal access token (classic): see
[Private images](server-setup.md#private-images).

## Registering the App

You do this once, on github.com, signed in as the account that owns your
fork of dockolin and your app repos (`you` in these docs).

1. Go to **Settings → Developer settings → GitHub Apps → New GitHub App**
   (<https://github.com/settings/apps/new>).
2. Set **GitHub App name**. App names are unique across all of GitHub, so
   `dockolin` is likely taken: pick one such as `dockolin-you`. The agent
   never reads the name. These docs call the App `dockolin`; read your App's
   name wherever they do. Set **Homepage URL** to your fork,
   `https://github.com/you/dockolin`. Any URL is accepted.
3. Under **Webhook**, untick **Active**. The agent polls, so it needs no
   webhook.
4. Under **Permissions → Repository permissions**, set the four permissions
   in the table above. Leave every other permission at **No access**.
5. Under **Where can this GitHub App be installed?**, pick **Only on this
   account**. See [Why the App stays private](#why-the-app-stays-private).
6. Click **Create GitHub App**. Note the **App ID** on the next page: a
   number, such as `123456`.
7. Under **Private keys**, click **Generate a private key**. The browser
   downloads a `.pem` file.
8. Click **Install App**, then **Install** on your account. Pick **Only
   select repositories** and choose your fork, `you/dockolin`, and the app
   repos the agent deploys, such as `you/shop`. The agent fetches its own
   code from the fork's `main` to update itself (see
   [Self-update](#self-update)).
9. Optionally, under **General → Display information**, upload
   [`docs/logo.png`](logo.png) as the logo, and set **Badge background
   color** to `#0b1a2c`. GitHub shows the logo as the avatar of the App's
   bot, which creates the agent's Deployments and their statuses.

To check it worked: **Settings → Applications → Installed GitHub Apps**
lists the App, and its **Configure** page lists the repos you picked.

To deploy another app repo later, add it to the installation on that
**Configure** page, under **Repository access**. The installation is the
list of apps: see
[Adding an app](adding-an-app.md#5-install-the-github-app-on-the-repo).

### Why the App stays private

The agent treats every repo of every installation of the App as a
candidate app. It doesn't check which account an installation is on. With
**Only on this account**, only you can install the App, so its installation
is as safe a list as a file on the server. If the App were public, anyone
could install it on their own repo, add a `.dockolin/deploy.yaml` to its
`main`, and have your server run their images. Never change it to **Any
account**.

The same rule is why you need a fork: a private App can't be installed on
another account's repo, so yours can't be installed on upstream
`dkomeza/dockolin`. The fork, the App and the app repos all live on one
account.

### An App owned by an organization

You can register the App under an organization instead: **Organization
settings → Developer settings → GitHub Apps → New GitHub App**. **Only on
this account** then means only on that organization. The fork and every app
repo must be in that organization, and its owners and the App's managers
decide which repos are apps. The image cleanup in the images workflow works
only for packages owned by a user: see
[GHCR image cleanup](#ghcr-image-cleanup).

## On the server

Copy the `.pem` file to the server, then run the bootstrap from your clone
of the fork (see [Bootstrap](server-setup.md#5-bootstrap) for every prompt):

```sh
./bootstrap
```

Its first two prompts are the App's:

| Prompt                                        | Takes                                | Written to                                        |
| --------------------------------------------- | ------------------------------------ | ------------------------------------------------- |
| `GitHub App ID`                               | Digits only                          | `agent.env` as `GITHUB_APP_ID`                    |
| `Path to the GitHub App's private key (.pem)` | A readable file with a PEM key in it | The secrets directory, copied as `github-app-key` |

Its last prompt, `Agent repo it updates itself from, owner/name (your fork
of dockolin)`, is the repo the App must also be installed on. Answer
`you/dockolin`. It is written to `agent.env` as `DOCKOLIN_REPO`. On a first
run it offers upstream, `dkomeza/dockolin`, which your App can't be
installed on: type your fork instead of pressing Enter.

Delete the `.pem` file afterwards: the secrets directory holds the only copy
you need.

Then start the agent, from the same clone (see
[Start the agent](server-setup.md#6-start-the-agent)):

```sh
docker compose -f agent.compose.yaml up -d --build
```

### What the agent checks on start

On start, the agent reads `GITHUB_APP_ID` and signs a JWT with the key. It
calls nothing on GitHub. It stops with `Can't start:` when:

- `GITHUB_APP_ID` is missing: `GITHUB_APP_ID is not set. Run bootstrap.`
- `GITHUB_APP_ID` isn't digits:
  `GITHUB_APP_ID is "my-app", not the App's numeric ID. Run bootstrap.`
- the key file is missing or unreadable:
  `Can't read the secret github-app-key in /run/secrets: …. Run bootstrap.`
- the key file is empty:
  `the secret github-app-key in /run/secrets is empty. Run bootstrap.`
- the key isn't a private key Node can parse: the parser's error.
- `DOCKOLIN_REPO` isn't `owner/name`:
  `DOCKOLIN_REPO is "…", not a GitHub repo's owner/name. Run bootstrap.`

A started agent logs which repo it updates itself from:

```text
Updates itself from you/dockolin's main, which the GitHub App must be installed on
```

### A wrong App ID or a missing installation

A numeric App ID that is wrong, a key of another App, or an App that isn't
installed where it should be, doesn't stop the start. It shows up on each
loop instead. To check, read the logs (see [Logs](operations.md#logs)):

- The agent can't list the App's installations. It keeps deploying the
  apps of the last list it had, and counts down or tears down none. On a
  fresh start there is no last list, so nothing is deployed. It logs this
  once while it lasts:

  ```text
  Couldn't list the repos the GitHub App is installed on, so the last list stands, and no app is counted down or torn down: GitHub App GET /app/installations?per_page=100&page=1: HTTP 401 …
  ```

- The agent can't get a token for its fork. It keeps running, deploys the
  apps, and logs this on every loop:

  ```text
  Self-update: couldn't fetch you/dockolin's main, trying again next loop: The GitHub App 123456 isn't installed on you/dockolin, or can't see it: GitHub App GET /repos/you/dockolin/installation: HTTP 404 …
  ```

With the App ID and key right and the App installed on the fork, neither
line shows. The fork itself is in the installation but has no deploy config,
so the agent logs once:

```text
you/dockolin: no .dockolin/deploy.yaml on main, so it isn't an app
```

## How the agent uses it

For each GitHub call, the agent asks for a token for the repo:

1. It reuses the token it has for that repo while the token has more than 10
   minutes left.
2. Otherwise, it signs a JWT with the App's private key. The JWT is good for
   9 minutes, with its start backdated a minute for clock drift. With it, the
   agent looks up the App's installation on the repo, then mints an
   installation token limited to that repo only.

It looks the installation up on every mint, so an App you uninstall and
install again keeps working. Calls that need a new token at the same time
share one mint. A deploy that runs for many minutes never holds a token that
expires partway through it.

On every loop the agent also lists the repos the App is installed on, which
are the apps when their `main` has a deploy config. With the JWT, it lists
the App's installations, then lists each installation's repos with a token
of that installation's that has only the Metadata permission, kept until it
is close to expiring like the others. A listing that fails partway counts as
failed: the agent keeps the last list it had. Each listing reads at most 50
pages of 100, so more than 5,000 installations, or more than 5,000 repos in
one installation, makes the listing fail.

Every call to GitHub's API times out after 30 seconds. The tokens live only
in the agent's memory. A restart mints new ones.

## Self-update

The agent keeps its own clone of the agent repo's `main` in the Docker
volume `dockolin-src`. The agent repo is `DOCKOLIN_REPO` in `agent.env`, your
fork. At the start of every loop, the agent fetches the fork's `main` with an
installation token for it. When `main` is a commit other than the one the
agent was built from, a helper container, `dockolin-updater`, rebuilds the
agent from the clone and replaces it:

```text
Self-update: rebuilding on main 1a2b3c4, since main moved on from 9f8e7d6
```

The helper's output follows in the log, each line prefixed `[self-update]`.
A loop starts 30 seconds after the last one ends, so a merge to the fork's
`main` reaches the running agent at the start of the next loop, once any
deploy in the current one has finished. An agent you started by hand moves
onto `main` on its first loop, with `since this agent was started by hand`.

Only the agent repo's `main` is ever fetched or built. No other branch is,
and no app repo's code is. So whoever can merge to your fork's `main`
decides what runs as root on your server: protect that branch. The agent
follows every commit on `main`, not Releases.

If the helper's build fails, or runs past 20 minutes, the old agent keeps
running. It doesn't try that `main` again until the next merge to `main` or
a restart: the commits that failed are kept in memory only.

If the App isn't installed on the fork, or `DOCKOLIN_REPO` names a repo the
App can't see, the agent still deploys the apps, but logs on every loop that
it couldn't fetch `main` (see
[A wrong App ID or a missing installation](#a-wrong-app-id-or-a-missing-installation)).
Update it by hand then: see
[Updating the agent](server-setup.md#updating-the-agent).

## Rotating the key

1. Generate a new private key on the App's settings page.
2. Run the bootstrap again. Give it the new `.pem` path, and press Enter for
   everything else. It rewrites `github-app-key` in place.
3. Delete the old key on the App's settings page.

The agent reads the key each time it mints a token, so it signs with the
new key from its next mint, without a restart. Until then it keeps using
the tokens it already has.

The App ID is read only on start. Changing it, or `DOCKOLIN_REPO`, needs the
agent recreated (see
[Changing a setting or rotating a key](server-setup.md#changing-a-setting-or-rotating-a-key)):

```sh
docker compose -f agent.compose.yaml up -d --force-recreate
```

## GHCR image cleanup

An installation token can't delete GHCR packages owned by a user. Image
cleanup stays in the shared images workflow, which deletes old versions with
the calling repo's own `GITHUB_TOKEN`: see
[Cleanup](images-workflow.md#cleanup). It looks packages up under
`users/<owner>`, so for an organization's packages it finds none and
deletes nothing.

GitHub's docs say an App can't do it, in two places:

- [About permissions for GitHub Packages](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages):
  GitHub Packages supports authentication only with a personal access token
  (classic). Deleting a package needs the `read:packages` and
  `delete:packages` scopes.
- [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps):
  there is no Packages permission for GitHub Apps, and the
  [packages REST endpoints](https://docs.github.com/en/rest/packages/packages)
  list only OAuth app tokens and classic PATs.
