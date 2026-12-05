# The agent's GitHub App

The agent calls GitHub as a private GitHub App on dkomeza's account, not
with a personal access token (PAT). For each app repo it deploys, and for
`dkomeza/dockolin` itself, it gets an installation token that:

- covers only that one repo;
- carries only the App's permissions, listed below;
- expires after an hour.

The App's private key lives only on the home server, in the agent's secrets
directory (`0700`, every file `0600`). It never goes into GitHub Actions or
any repo.

## Permissions

The App asks for the fewest permissions the agent needs. All of them are
repository permissions. It has no account permissions.

| Permission    | Access         | Why                                                                                   |
| ------------- | -------------- | ------------------------------------------------------------------------------------- |
| Deployments   | Read and write | Reads the Deployments it plans from, creates PR Previews' Deployments, sets statuses. |
| Pull requests | Read-only      | Lists the open PRs.                                                                   |
| Contents      | Read-only      | Reads each app's deploy config from its `main` (BAN-109), and fetches its own `main`. |
| Metadata      | Read-only      | Required by GitHub for every App.                                                     |

It has no Packages permission, because GitHub Apps can't have one (see
[GHCR image cleanup](#ghcr-image-cleanup)). It needs none to read images:
the agent reads the public GHCR packages anonymously.

## Registering the App

You do this once, on github.com, signed in as dkomeza.

1. Go to **Settings → Developer settings → GitHub Apps → New GitHub App**
   (<https://github.com/settings/apps/new>).
2. Set **GitHub App name** to `dockolin`. App names are unique across all of
   GitHub, so if it's taken, pick another, such as `dockolin-dkomeza`. Set
   **Homepage URL** to `https://github.com/dkomeza/dockolin`.
3. Under **Webhook**, untick **Active**. The agent polls, so it needs no
   webhook.
4. Under **Permissions → Repository permissions**, set the four permissions
   in the table above. Leave every other permission at **No access**.
5. Under **Where can this GitHub App be installed?**, pick **Only on this
   account**.
6. Click **Create GitHub App**. Note the **App ID** on the next page.
7. Under **Private keys**, click **Generate a private key**. The browser
   downloads a `.pem` file.
8. Click **Install App**, then **Install** on dkomeza's account. Pick **Only
   select repositories** and choose `dkomeza/dockolin` and the app repos the
   agent deploys, such as `dkomeza/banki`. The agent fetches its own code
   from `dkomeza/dockolin`'s `main` to update itself (see
   [Self-update](#self-update)).
9. Back under **General**, in **Display information**, upload
   [`docs/logo.png`](logo.png) as the logo, and set **Badge background
   color** to `#0b1a2c`. GitHub shows the logo as the avatar of the App's
   bot, which creates the agent's Deployments and their statuses.

To deploy another app repo later, add it to the installation under
**Settings → Applications → Installed GitHub Apps → Configure**. The
installation is the list of apps: see [adding-an-app.md](adding-an-app.md).

## On the server

Copy the `.pem` file to the server, then run the bootstrap:

```sh
./bootstrap
```

It asks for the App ID and for the path of the `.pem` file. It copies the
key into the secrets directory as `github-app-key`, and writes the App ID to
`agent.env` as `GITHUB_APP_ID`. Delete the `.pem` file afterwards: the
secrets directory holds the only copy you need.

If the secrets directory still has `github-token` from before the App, the
bootstrap tells you. The agent no longer reads it, so delete the file and
revoke that PAT on GitHub.

Then start or update the agent:

```sh
docker compose -f agent.compose.yaml up -d --build --force-recreate
```

On start, the agent mints its first token. If the App ID or key is wrong, or
the App isn't installed on the repo, the agent exits and says so.

## How the agent uses it

For each GitHub call, the agent asks for a token for the repo:

1. It reuses the token it has for that repo while the token has more than 10
   minutes left.
2. Otherwise, it signs a JWT with the App's private key. The JWT is good for 9
   minutes. With it, the agent looks up the App's installation on the repo and
   mints an installation token for that repo only.

Each call takes its token from the cache. A deploy that runs for many minutes
never holds a token that expires partway through it.

On every loop the agent also lists the repos the App is installed on, which
are the apps when their `main` has a deploy config (BAN-119). With the JWT,
it lists the App's installations, then lists each installation's repos with
a token of that installation's that has only the Metadata permission, kept
until it is close to expiring like the others. A listing that fails partway
counts as failed: the agent keeps the last list it had.

## Self-update

The agent keeps its own clone of `dkomeza/dockolin`'s `main`. It fetches that
clone at the start of every loop, with an installation token for
`dkomeza/dockolin`. When `main` is a commit other than the one the agent was
built from, a helper container rebuilds the agent from the clone and replaces
it. A merge to `main` reaches the running agent within a loop or two. An
agent a person started by hand moves onto `main` on its first loop.

Only `dkomeza/dockolin`'s `main` is ever fetched or built. No app repo's code
is. If the helper's build fails, the old agent keeps running, and it doesn't
try that `main` again until the next merge or a restart.

If the App isn't installed on `dkomeza/dockolin`, the agent still deploys the
apps, but logs on every loop that it couldn't fetch `main`.

## Rotating the key

1. Generate a new private key on the App's settings page.
2. Run the bootstrap again. Give it the new `.pem` path, and press Enter for
   everything else. It rewrites `github-app-key` in place.
3. Delete the old key on the App's settings page.

The agent reads the key each time it mints a token, so it picks up the new
key without a restart. It keeps using a token it already has until that
token is close to expiring. Changing the App ID needs
`up -d --force-recreate`.

## GHCR image cleanup

An installation token can't delete GHCR packages owned by a user. Image
cleanup stays in the shared [images workflow](images-workflow.md).

GitHub's docs say so in two places:

- [About permissions for GitHub Packages](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages):
  GitHub Packages supports authentication only with a personal access token
  (classic). Deleting a package needs the `read:packages` and
  `delete:packages` scopes.
- [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps):
  there is no Packages permission for GitHub Apps, and the
  [packages REST endpoints](https://docs.github.com/en/rest/packages/packages)
  list only OAuth app tokens and classic PATs.

To check against GHCR itself once the App exists, list a package's versions
with an installation token. Listing changes nothing, and deleting needs at
least that much access. GitHub should refuse it with 401 or 403:

```sh
curl -i \
  -H "Authorization: Bearer $INSTALLATION_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/users/dkomeza/packages/container/banki-api/versions
```
