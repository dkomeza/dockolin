# Setting up the server

How to run the agent on your own server, once, before the first app. At the
end of this page the agent runs, updates itself from your fork of dockolin,
and deploys every repo your GitHub App is installed on that has a deploy
config. To add the first app, go on to [adding-an-app.md](adding-an-app.md).

The examples use the GitHub account `you`, the fork `you/dockolin`, the
Pangolin at `https://pangolin.example.com` with its Integration API at
`https://api.pangolin.example.com/v1`, and the Pangolin org `my-org`. Swap in
your own.

## What you need

- **A Linux server** with:
  - **x86_64**, if any app has PR Previews: the shared images workflow builds
    PR images for `linux/amd64` only (see
    [images-workflow.md](images-workflow.md)).
  - **Rootful Docker with Compose v2**, its socket at `/var/run/docker.sock`.
    The agent and its self-update helper mount that path, so rootless Docker
    or another socket path doesn't work.
  - **Docker's default `bridge` network**, which the self-update helper runs
    on. A daemon set to `"bridge": "none"` breaks self-update.
  - **A user in the `docker` group**, who runs both `bootstrap` and
    `docker compose`. `bootstrap` runs `docker` without `sudo`.
  - **bash, coreutils and git**, for `bootstrap` and the clone.
  - **Outbound HTTPS** to `api.github.com`, `github.com`, `ghcr.io` and your
    Pangolin. The agent needs no inbound port: it publishes none.
  - **Only one agent.** Its names are fixed (the Compose project `dockolin`,
    the image `dockolin-agent`, the volume `dockolin-src`, the helper
    `dockolin-updater`), so one Docker host runs one agent.
- **A Pangolin** (Community edition) on a VPS, which your users reach, with
  its Integration API on: see [3. Pangolin](#3-pangolin). Each app's Newts
  run `fosrl/newt:1.18.1` (pinned in `agent/newts.ts`), so your Pangolin must
  accept that Newt.
- **A domain whose DNS you control**, for the apps. Each app's domain is set
  up in Pangolin and DNS when you add the app: see
  [adding-an-app.md](adding-an-app.md#6-dns-certificates-and-the-domain-in-pangolin).
- **A GitHub account** for the fork of dockolin and the GitHub App. Put both
  on the account that owns your app repos: see
  [1. Fork dockolin](#1-fork-dockolin).

The agent runs as root with the Docker socket, so it has the host's root
power. See [how-it-works.md](how-it-works.md#security-model) for what it
does with it.

## 1. Fork dockolin

Fork `dkomeza/dockolin` to your own account, as `you/dockolin`, and keep its
default branch named `main`.

The agent updates itself from one repo's `main`, the agent repo, which you
name as `DOCKOLIN_REPO` in [5. Bootstrap](#5-bootstrap). It fetches that
`main` with a token of your GitHub App, so the App must be installed on the
agent repo. Your App is private, so you can install it only on your own
account's repos, not on `dkomeza/dockolin`: the agent repo is your fork.

That also makes the fork the root of trust: whoever can merge to
`you/dockolin`'s `main` decides what runs as root on your server. The agent
builds and runs every new commit on that `main` on its next loop (see
[how-it-works.md](how-it-works.md#self-update)). Protect the branch
accordingly.

Fork under the same account as your app repos. Their workflows call the
shared images and secrets workflows from the fork, and the secrets workflow
needs `secrets: inherit`, which works only within one owner (see
[secrets-workflow.md](secrets-workflow.md#calling-it)).

To take upstream's changes later, review them, then sync the fork's `main`,
with GitHub's **Sync fork** button or:

```sh
gh repo sync you/dockolin --source dkomeza/dockolin --branch main
```

The agent picks up the new `main` on its next loop. See
[Updating the agent](#updating-the-agent).

## 2. Docker's address pools

The agent keeps `172.31.0.0/16` for apps' networks: each app gets a `/26`
and a `/28` from it (see
[deploy-config.md](deploy-config.md#each-apps-subnets)). Docker's own default
address pools include that range, so a network made without a subnet, such
as each Preview's `<project>_default`, could take it whole. Give Docker pools
that leave it out, before the first app.

1. Put this in `/etc/docker/daemon.json`, merged with anything already there.
   It keeps every other default pool:

   ```json
   {
     "default-address-pools": [
       { "base": "172.17.0.0/16", "size": 16 },
       { "base": "172.18.0.0/15", "size": 16 },
       { "base": "172.20.0.0/14", "size": 16 },
       { "base": "172.24.0.0/14", "size": 16 },
       { "base": "172.28.0.0/15", "size": 16 },
       { "base": "172.30.0.0/16", "size": 16 },
       { "base": "192.168.0.0/16", "size": 20 }
     ]
   }
   ```

2. Restart Docker:

   ```sh
   sudo systemctl restart docker
   ```

3. Check that no network is in the range yet:

   ```sh
   docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}' | grep ' 172\.31\.'
   ```

   It should print nothing. The pools apply only to networks made after the
   restart: a network already in the range keeps its subnet until you remove
   it.

## 3. Pangolin

The agent makes everything of an app's in Pangolin through the Integration
API, with an org API key. Set up four things:

1. **The Integration API.** Turn it on with
   `flags.enable_integration_api: true` in Pangolin's `config/config.yml`, and
   route a host of your choice, such as `api.pangolin.example.com`, to
   Pangolin's port 3003 in Traefik. Its URL is the Integration API URL that
   `bootstrap` asks for. It may end in `/v1` or not: the agent adds `/v1`
   when it's missing.
2. **The org.** The agent works in one org, by its ID, such as `my-org`. It
   makes every app's sites and resources there.
3. **The Newts' endpoint.** The URL every app's Newts reach Pangolin at,
   such as `https://pangolin.example.com`. It must be an `http://` or
   `https://` URL with no spaces, quotes, backticks, backslashes or `$`.
4. **An org API key**, with the actions in the table below. `bootstrap`
   asks for it and keeps it as `pangolin-api-key`.

The key reaches the whole org, so the agent's code is the guard. Of the
org's sites it touches only its apps' own, `<app>-previews` and
`<app>-long-lived`, found by their niceIds. It makes Previews' resources
only on an app's Previews site and installations' resources only on its
long-lived site, and deletes a site only when it tears its app down (see
[adding-an-app.md](adding-an-app.md#removing-an-app)).

### The API key's permissions

Give the key these 12 actions, and no others. They are every call in
`agent/pangolin.ts`:

| Action             | Call                                           | What the agent uses it for                                                                 |
| ------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `getSite`          | `GET /org/{org}/site/{niceId}`                 | Finds each app's two sites by niceId, every loop, and on teardown.                         |
| `createSite`       | `PUT /org/{org}/site`                          | Makes a site that is missing, as a Newt site.                                              |
| `reGenerateSecret` | `POST /re-key/{siteId}/regenerate-site-secret` | Gives a site's Newt a new secret when its settings in `newts/` are missing or wrong.       |
| `deleteSite`       | `DELETE /site/{siteId}`                        | Deletes an app's sites when it tears the app down.                                         |
| `listOrgDomains`   | `GET /org/{org}/domains`                       | Looks up each app's `domain` among the org's domains.                                      |
| `listResources`    | `GET /org/{org}/public-resources`              | Lists the org's resources, every loop, to see which are the agent's.                       |
| `createResource`   | `PUT /org/{org}/public-resource`               | Makes the resource of a Preview or a long-lived installation.                              |
| `updateResource`   | `POST /public-resource/{id}`                   | Turns SSO off on each resource it makes.                                                   |
| `createTarget`     | `PUT /public-resource/{id}/target`             | Gives each new resource its one target.                                                    |
| `deleteResource`   | `DELETE /public-resource/{id}`                 | Deletes a removed Preview's resource, a half-made one, and an app's resources on teardown. |
| `listTargets`      | `GET /public-resource/{id}/targets`            | Reads each resource's targets, to keep them in line with the app's `route`.                |
| `updateTarget`     | `POST /target/{targetId}`                      | Updates a target whose container, port or health check differs from `route`.               |

The agent calls nothing else: `listSites`, `getResource` and
`deleteTarget` aren't needed.

Two groups can be left out, at a cost:

- **Without `listTargets` or `updateTarget`**, the agent still deploys, but
  it can't update an existing resource's target when the app's `route`
  changes (see [deploy-config.md](deploy-config.md#the-route)). It logs, for
  each resource whose targets it can't read or update, each time it checks
  (after the app's `main` moves, and every 20th loop):

  ```text
  shop-edge: couldn't update its Pangolin resource's target, so it routes as before: Pangolin GET /public-resource/12/targets: HTTP 403 …
  ```

- **Without `deleteSite`**, everything works until an app is torn down. Its
  teardown then fails, and is tried again every loop:

  ```text
  shop: couldn't finish its teardown, so it is tried again next loop: …
  ```

Every other action is needed: without it, an app's deploys wait, or the
whole loop fails (a failed resource listing fails every app's loop).

## 4. The GitHub App

Register a private GitHub App on your account, with no webhook, and install
it on `you/dockolin`. You install it on each app repo later, when you add
the app: its installation is the list of apps. Note the **App ID** and keep
the downloaded `.pem` private key for the next step.

The steps and the four permissions are in
[github-app.md](github-app.md#registering-the-app). Keep **Only on this
account**: the agent deploys every repo of every installation of the App,
so an App others could install would let them add apps to your server.

## 5. Bootstrap

`bootstrap` writes the agent's own settings and secrets, asking for each
one. It names no app.

1. Copy the App's `.pem` file to the server.
2. On the server, as the user in the `docker` group, clone your fork:

   ```sh
   git clone https://github.com/you/dockolin.git
   cd dockolin
   ```

3. Run `bootstrap` from the clone. It needs `age-keygen.ts` beside it, and
   the first run pulls a Bun image to make the age key:

   ```sh
   ./bootstrap
   ```

It writes everything to the secrets directory, `$DOCKOLIN_SECRETS`, by
default `~/.config/dockolin`. It refuses a directory inside a git work tree:

```text
bootstrap: /home/you/dockolin/secrets is inside a git work tree. Keep the secrets outside the clone (set DOCKOLIN_SECRETS).
```

Its prompts, in order:

| Prompt                                                                                  | Checked                                                                                                                                        | Written to                      |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `GitHub App ID`                                                                         | Digits only.                                                                                                                                   | `agent.env`, `GITHUB_APP_ID`    |
| `Path to the GitHub App's private key (.pem)`                                           | A readable file holding `-----BEGIN PRIVATE KEY-----` or `-----BEGIN RSA PRIVATE KEY-----`. A leading `~` is your home.                        | `github-app-key`, a copy        |
| `Pangolin Integration API URL (e.g. https://api.pangolin.example.com/v1)`               | Not checked as a URL.                                                                                                                          | `agent.env`, `PANGOLIN_API_URL` |
| `Pangolin org API key`                                                                  | Read without echo; never shown. May contain `$`.                                                                                               | `pangolin-api-key`              |
| `Pangolin org ID`                                                                       | Nothing more than the rules below.                                                                                                             | `agent.env`, `PANGOLIN_ORG_ID`  |
| `Newts' Pangolin endpoint, NEWT_ENDPOINT (e.g. https://pangolin.example.com)`           | Not checked as a URL by `bootstrap`; the agent checks it on start.                                                                             | `agent.env`, `NEWT_ENDPOINT`    |
| `Agent repo it updates itself from, owner/name (your fork of dockolin)`                 | `owner/name`, such as `you/dockolin`, not ending in `.git`. Defaults to `dkomeza/dockolin`: change it.                                         | `agent.env`, `DOCKOLIN_REPO`    |
| `GHCR token for private packages, a personal access token (classic) with read:packages` | Optional: Enter skips it, or keeps the current one, and `-` removes it. Read without echo; never shown. See [Private images](#private-images). | `ghcr-token`, empty when none   |

Every answer:

- may not be empty (`A value is needed.`), except the GHCR token, nor, except the `.pem` path, hold
  a space or a quote (`No spaces or quotes, please.`);
- may not hold `$` when it goes to `agent.env`, since Compose would read it
  as a variable (`No $, please: Compose would read it as a variable.`);
- defaults to the current value on a re-run, so Enter keeps it. The `.pem`
  path and the Pangolin key show `[set, Enter keeps it]` instead.

A bad answer asks again. When input runs out at a prompt with no current
value to keep, `bootstrap` stops with `bootstrap: no answer for: <prompt>`,
and writes no file. It writes only once every prompt is answered and the age key
is made or read.

On its first run, it also makes the server's age key pair, keeps the
private key as `age-key`, and prints the public key, the recipient each
app's secrets workflow encrypts to. It ends with:

```text
Saved to /home/you/.config/dockolin.

Made the age key, /home/you/.config/dockolin/age-key. Each app's secrets workflow encrypts to its recipient:
  age1…

Start or update the agent with:
  docker compose -f agent.compose.yaml up -d --build
```

A re-run keeps the key and says `Kept the age key, …` with the same
recipient. Note the recipient: each app's secrets workflow takes it (see
[secrets-workflow.md](secrets-workflow.md)). The agent logs it too, on every
start.

Then delete the `.pem` file you copied: the secrets directory holds the key.

### Private images

The agent reads each app's images from GHCR anonymously, which reaches only
public packages. For private ones it needs a GHCR token: the GitHub App's
own token can't read a private package (see
[github-app.md](github-app.md#permissions)).

1. As a user who can read every app's packages, create a
   [personal access token (classic)](https://github.com/settings/tokens/new)
   with only the `read:packages` scope. A fine-grained token won't do: GitHub
   Packages takes only classic ones. Give it an expiry you'll remember to
   renew.
2. Run `./bootstrap` and paste it at the GHCR token prompt.

The agent then sends it on its own lookups of each image's digest, and on
`docker compose pull`, through a Docker config it writes on its tmpfs, never
into an app's container or Compose file. GHCR ignores the user name, so the
token alone is enough. It is read on every lookup and pull: a new token
applies without a restart. With a token set, public packages still work.

**Run `bootstrap` and `docker compose` as the same user, with the same
`DOCKOLIN_SECRETS`.** Both default to `$HOME/.config/dockolin`, so a run
under `sudo`, whose `HOME` may be `/root`, looks in another directory. If you
set `DOCKOLIN_SECRETS`, export it in the shell that runs `docker compose`
too. It must be an absolute path with no `,`, `:` or newline, or self-update
fails with `DOCKOLIN_SECRETS is "…", not an absolute host path`.

## 6. Start the agent

From the clone's root, as the same user:

```sh
docker compose -f agent.compose.yaml up -d --build
```

It builds the image `dockolin-agent` on the server and starts the Compose
project `dockolin`. `up` fails if the secrets directory's `newts/` is
missing: run `bootstrap` first.

Follow its log, which has no timestamps of its own (`-t` adds them):

```sh
docker compose -f agent.compose.yaml logs -f -t agent
```

On start it logs:

```text
Updates itself from you/dockolin's main, which the GitHub App must be installed on
This server's age recipient, which each app's secrets workflow encrypts to: age1…
```

An agent you start by hand moves onto the agent repo's `main` on its first
loop, so next it clones the fork (the first time only) and rebuilds itself,
with the helper's build output prefixed `[self-update]`:

```text
Cloning https://github.com/you/dockolin.git (main only) into /src
Self-update: rebuilding on main 1a2b3c4, since this agent was started by hand
[self-update] …
```

The helper's `docker compose up` then replaces the agent, and the new agent
logs the two start lines again. From then on, each loop is 30 seconds of
sleep plus the loop's own work. The agent repo is installed but has no
deploy config, so the agent says once:

```text
you/dockolin: no .dockolin/deploy.yaml on main, so it isn't an app
```

That line, with nothing after it, is a healthy agent with no apps yet. Check
that the container stays up:

```sh
docker compose -f agent.compose.yaml ps
```

If something is wrong, you see one of these:

| Log line                                                                                                                                             | Cause                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Can't start: …`, and the container restarts over and over                                                                                           | A setting or secret file is missing or wrong: see [The agent's settings](#the-agents-settings).      |
| `Couldn't list the repos the GitHub App is installed on, so the last list stands, and no app is counted down or torn down: …`                        | A wrong App ID, or a key of another App. On start the agent only checks that the key can sign.       |
| `Self-update: couldn't fetch you/dockolin's main, trying again next loop: The GitHub App 123456 isn't installed on you/dockolin, or can't see it: …` | The App isn't installed on the agent repo, or `DOCKOLIN_REPO` names another repo. Apps still deploy. |
| `Self-update: couldn't fetch dkomeza/dockolin's main, trying again next loop: …`                                                                     | `DOCKOLIN_REPO` was left at its default: run `bootstrap` again and name your fork.                   |
| `Self-update to main 1a2b3c4 failed: the helper exited 1. Keeping this agent, and not trying main 1a2b3c4 again`                                     | The build of that `main` failed. Its output is in the `[self-update]` lines before it.               |

More are in [operations.md](operations.md#troubleshooting).

Next: [add the first app](adding-an-app.md).

## The secrets directory

`$DOCKOLIN_SECRETS`, by default `~/.config/dockolin`, outside the clone.
`bootstrap` makes it, and `newts/`, with mode `0700`, and writes every file
with mode `0600`, in place, so a file the agent has mounted sees the new
value. The agent runs as root with `DAC_READ_SEARCH` and `DAC_OVERRIDE` to
read and write them. Nothing in it is on GitHub.

| File                         | What it is                                                                                             | Written by                                     | In the container                 | Read                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------- | -------------------------------- | --------------------------------------------------------- |
| `agent.env`                  | The settings: `GITHUB_APP_ID`, `PANGOLIN_API_URL`, `PANGOLIN_ORG_ID`, `NEWT_ENDPOINT`, `DOCKOLIN_REPO` | `bootstrap`, on every run                      | Its environment (`env_file`)     | On start                                                  |
| `github-app-key`             | The GitHub App's private key                                                                           | `bootstrap`, when given a `.pem` path          | `/run/secrets/github-app-key`    | On start, and on every token it mints                     |
| `pangolin-api-key`           | The Pangolin org API key                                                                               | `bootstrap`, on every run                      | `/run/secrets/pangolin-api-key`  | On start only                                             |
| `age-key`                    | The server's age identity, `AGE-SECRET-KEY-1…`                                                         | `bootstrap`, once, when there is none          | `/run/secrets/age-key`           | On start, and on every decrypt of an app's secrets lock   |
| `ghcr-token`                 | A GHCR personal access token (classic), or empty: see [Private images](#private-images)                | `bootstrap`, on every run, empty when none     | `/run/secrets/ghcr-token`        | On every image lookup and pull. Must exist, or `up` fails |
| `newts/`                     | Each app's Newts' settings                                                                             | `bootstrap` makes it empty; the agent fills it | `/run/secrets/newts`, read-write | Must exist, or `up` fails                                 |
| `newts/<app>-previews.env`   | `PANGOLIN_ENDPOINT`, `NEWT_ID` and `NEWT_SECRET` of the app's Previews Newt                            | The agent, when it makes or re-keys the site   | Its Newt's `env_file`            | When the agent brings up `<app>-newts`, every loop        |
| `newts/<app>-long-lived.env` | The same, for the app's long-lived Newt                                                                | The agent                                      | Its Newt's `env_file`            | The same                                                  |

Delete an app's file in `newts/`, and the agent re-keys that site on its
next loop and writes a new one.

The self-update helper mounts the whole directory read-only at its host
path, so the agent it builds gets the same files.

## The agent's settings

Each is read on start. One that is missing or malformed stops the start:
the agent logs `Can't start: <message>` and exits 1, and Compose's
`restart: unless-stopped` starts it again, over and over, until it's fixed.

From `agent.env`, written by `bootstrap`:

| Variable           | Value                                                                                                   | `Can't start:` messages                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`    | The App's numeric ID.                                                                                   | `GITHUB_APP_ID is not set. Run bootstrap.` / `GITHUB_APP_ID is "…", not the App's numeric ID. Run bootstrap.`                       |
| `PANGOLIN_API_URL` | The Integration API's URL, with or without `/v1`. Only checked non-empty.                               | `PANGOLIN_API_URL is not set. Run bootstrap.`                                                                                       |
| `PANGOLIN_ORG_ID`  | The org's ID. Only checked non-empty.                                                                   | `PANGOLIN_ORG_ID is not set. Run bootstrap.`                                                                                        |
| `NEWT_ENDPOINT`    | Every Newt's `PANGOLIN_ENDPOINT`: `http(s)://…`, with no spaces, quotes, backticks, backslashes or `$`. | `NEWT_ENDPOINT is not set. Run bootstrap.` / `NEWT_ENDPOINT is "…", not an http(s) URL with no spaces, quotes or $. Run bootstrap.` |
| `DOCKOLIN_REPO`    | The agent repo, `owner/name`. Unset or empty means `dkomeza/dockolin`.                                  | `DOCKOLIN_REPO is "…", not a GitHub repo's owner/name. Run bootstrap.`                                                              |

From the secret files:

| File               | `Can't start:` messages                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-app-key`   | `Can't read the secret github-app-key in /run/secrets: …. Run bootstrap.` / `the secret github-app-key in /run/secrets is empty. Run bootstrap.`, or the key-parsing error of a file that isn't a private key |
| `pangolin-api-key` | The same two, for `pangolin-api-key`                                                                                                                                                                          |
| `age-key`          | The same two, for `age-key`, or `age-key isn't an age identity, AGE-SECRET-KEY-1…. Run bootstrap.`                                                                                                            |

`ghcr-token` isn't read on start. A value with a space inside fails each
lookup with `ghcr-token isn't a token: it has spaces or other characters no
token has. Run bootstrap.`

Set by `agent.compose.yaml`, not by you:

| Variable           | Value                                                                                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOME`             | `/tmp`, the container's tmpfs, where the docker CLI and git keep their config.                                                                                    |
| `DOCKOLIN_COMMIT`  | The agent repo's commit the self-update helper built this agent from. Empty when a person starts it, which makes the agent rebuild onto `main` on its first loop. |
| `DOCKOLIN_SECRETS` | The secrets directory's host path, `${DOCKOLIN_SECRETS:-${HOME}/.config/dockolin}` from the shell that ran `docker compose`. Used only to hand it to the helper.  |

On start the agent calls neither GitHub nor Pangolin. A wrong but numeric App
ID, an App that isn't installed, or a wrong Pangolin URL, org or key shows up
in the loops' log lines instead: see [6. Start the agent](#6-start-the-agent)
and [operations.md](operations.md#troubleshooting).

## Updating the agent

**By itself.** At the start of every loop the agent fetches the agent
repo's `main`. When it isn't the commit the agent runs, the agent starts the
helper container `dockolin-updater`, which runs
`docker compose --file /src/agent.compose.yaml up --detach --build` on the
agent's own clone and replaces the agent. It follows every commit on `main`,
not Releases. A `main` whose update fails isn't tried again until `main`
moves on or the agent restarts. See
[github-app.md](github-app.md#self-update).

**By hand.** From the clone:

```sh
git pull
docker compose -f agent.compose.yaml up -d --build
```

An agent started by hand moves onto the agent repo's `main` on its first
loop, so what runs in the end is always the fork's `main`, not your clone's
checkout. To run a change, merge it to the fork's `main`.

**From upstream.** Sync the fork, as in [1. Fork dockolin](#1-fork-dockolin).
The agent rebuilds on the fork's new `main` by itself.

**A version that adds a secret file**, such as `ghcr-token`, needs
`./bootstrap` run again first, from a clone at that version: Compose won't
make the agent's container while a secret file is missing, so self-update
fails, and the agent that was running keeps running. Run `git pull` and
`./bootstrap` in your clone, pressing Enter to keep each value, then
`docker compose -f agent.compose.yaml up -d --build`.

## Changing a setting or rotating a key

Run `bootstrap` again from the clone: Enter keeps each value you don't
change. Then:

| What changed                                                                           | Then                                                                                                           |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| The GitHub App's key                                                                   | Nothing: the agent reads the key on every token it mints. See [github-app.md](github-app.md#rotating-the-key). |
| The Pangolin org API key                                                               | Recreate the agent: it reads the key once, on start.                                                           |
| Anything in `agent.env`: App ID, Pangolin URL or org, `NEWT_ENDPOINT`, `DOCKOLIN_REPO` | Recreate the agent: its environment is set when the container is made.                                         |
| The age key                                                                            | See [secrets-workflow.md](secrets-workflow.md#the-servers-key).                                                |
| The GHCR token                                                                         | Nothing: the agent reads it on every lookup and pull.                                                          |

To recreate the agent, from the clone:

```sh
docker compose -f agent.compose.yaml up -d --force-recreate
```

Check the start lines in the log. After a new `NEWT_ENDPOINT`, the agent
rewrites each app's Newts' settings on its next loop, and logs, per site:

```text
shop: rewrote its shop-previews Newt's settings for https://pangolin.example.com
```

## Removing dockolin from a server

1. **Remove the apps first.** Take each app repo out of the GitHub App's
   installation. The agent tears each app down 24 hours later, keeping its
   data volumes: see
   [adding-an-app.md](adding-an-app.md#removing-an-app). Wait for each
   app's `torn down` line. If the agent is already gone, clean each app up
   by hand: see [operations.md](operations.md#cleaning-up-by-hand).
2. **Stop the agent and remove its project,** from the clone:

   ```sh
   docker compose -f agent.compose.yaml down
   ```

3. **Remove what `down` leaves:** the clone's volume, the image, and a
   helper container if one is left:

   ```sh
   docker volume rm dockolin-src
   docker image rm dockolin-agent
   docker rm dockolin-updater
   ```

   `docker rm` says there is no such container when there is none.

4. **Delete the secrets directory:**

   ```sh
   rm -rf "${DOCKOLIN_SECRETS:-$HOME/.config/dockolin}"
   ```

5. **Off the server:** delete the Pangolin org API key, and delete the
   GitHub App or its private key.

Each app's data volumes, `<app>-<environment>-data`, outlive the teardown:
delete them with `docker volume rm` once you no longer need them.
