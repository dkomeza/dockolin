# Running dockolin day to day

How to watch the agent, look at what it runs, fix what it reports, restore
an installation's data by hand, and clean up after it. It assumes the server
is set up as [server-setup.md](server-setup.md) says, and uses the running
example: the operator's fork `you/dockolin`, and the app `shop` from
`you/shop`, at `shop.example.com`, with the installations `edge` and
`production`.

The agent keeps no state of its own: everything it knows comes from Docker,
GitHub and Pangolin on every loop (see
[No state of its own](how-it-works.md#no-state-of-its-own)). So you can
inspect, restart or fix things by hand at any time, and the next loop picks
up from what it finds.

## Logs

The agent writes plain lines to its container's output. From the clone the
agent was started from, as the user who ran `bootstrap`:

```sh
docker compose -f agent.compose.yaml logs -f -t agent
```

Or from anywhere, by the container's name:

```sh
docker logs -f -t dockolin-agent-1
```

The lines carry no timestamps of their own, so pass `-t`. There are no log
levels and nothing to configure. Lines go to both stdout and stderr (a failed
deploy's line goes to stdout), so merge them with `2>&1` before you filter.

Each line starts with what it is about:

| Prefix                                                                              | About                                                                                                         |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| none                                                                                | The agent itself: its start, its self-update, the GitHub App's installation, `Loop failed: …`.                |
| `you/shop:`                                                                         | An installed repo, before it is an app: no `main`, no deploy config, or a config that is refused.             |
| `shop:`                                                                             | The app: its sites, networks and Newts, its config being read, its domain, a name clash, its teardown.        |
| `shop: PR Previews:`, `shop: Slug Previews:`                                        | One of the app's Preview pools, when its GitHub reads fail and it waits a loop.                               |
| `shop: long-lived installations:`                                                   | The app's installations, when their GitHub reads fail and they wait a loop.                                   |
| `shop-pr-12:`, `shop-slug-checkout:`                                                | One Preview: its actions, deploy, health check and resource.                                                  |
| `shop-edge:`, `shop-production:`                                                    | One long-lived installation: its resource, deploy, Snapshot, rollback.                                        |
| `[self-update]`                                                                     | The self-update helper's build, as it runs.                                                                   |
| `[shop-pr-12 pull]`, `[shop-production migrate]`, `[shop-production snapshot take]` | The output of a command the agent runs for a project, as it runs, under the project and step or command name. |

A refusal, something that blocks an app until someone acts, is logged once
when it starts, and not again while it lasts from one loop to the next. If it
goes away and comes back, it is logged again, and so is every refusal that
still holds after a restart. So a quiet log doesn't mean a problem is gone: it
means nothing changed. Most failures that may pass by themselves, such as
GitHub not answering, are logged on every loop they happen; a few, such as an
app's Pangolin sites or networks failing, are logged once while they last.

To follow one app, filter on its name:

```sh
docker logs -f -t dockolin-agent-1 2>&1 | grep shop
```

GitHub shows the outcome of each deploy on its Deployment, in the app repo's
**Environments** or a pull request's timeline. The Deployment's description
is short and fixed (see
[Statuses the agent sets](deployments.md#statuses-the-agent-sets)); the
detail is in the agent's log, under the project's prefix.

### A healthy start

On start the agent logs its agent repo and the server's age recipient, then,
when started by hand, rebuilds itself onto the fork's `main` on its first
loop: the lines are in [6. Start the agent](server-setup.md#6-start-the-agent).
Then it logs once per repo the GitHub App is installed on:

```text
you/dockolin: no .dockolin/deploy.yaml on main, so it isn't an app
shop: deploying you/shop by its config at main 9f8e7d6
```

The first line is expected: the fork is installed so the agent can update
itself from it, and it has no deploy config. After that, a loop that has
nothing to do logs nothing.

## Inspecting what runs

Everything the agent makes is a plain Docker object, named after the app.
None of these commands changes anything.

**The agent.** Its container is `dockolin-agent-1`, of the Compose project
`dockolin`:

```sh
docker compose -f agent.compose.yaml ps
```

`Up` is healthy. `Restarting` means it exits on start: see
[The agent won't start](#the-agent-wont-start).

**Every project.** Each Preview, installation and app's Newts is a Compose
project:

```sh
docker compose ls --all
```

| Project              | What it is                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `dockolin`           | The agent.                                                                                              |
| `shop-newts`         | The app's two Newts, its two networks, and the Newts' own network out to Pangolin, `shop-newts_tunnel`. |
| `shop-pr-12`         | The PR Preview of pull request 12.                                                                      |
| `shop-slug-checkout` | The Slug Preview `checkout`.                                                                            |
| `shop-edge`          | The long-lived installation `edge`.                                                                     |

A project's containers are `<project>-<service>-1`, such as `shop-pr-12-web-1`
or `shop-production-api-1`. To see what commit a project runs, and when it
was deployed, read its labels:

```sh
docker inspect shop-pr-12-web-1 --format '{{json .Config.Labels}}'
```

A Preview's labels are `shop.preview.pr` (or `shop.preview.slug`),
`shop.preview.sha`, `shop.preview.deployed-at` and one
`shop.preview.<service>-digest` for each built service. An installation's are
`shop.long-lived.environment`, `shop.long-lived.sha`,
`shop.long-lived.deployed-at` and `shop.long-lived.<service>-digest`.

**The apps on the server.** The agent finds them by their Newts' labels:

```sh
docker ps --all --filter label=dockolin.app \
  --format '{{.Names}}\t{{.Label "dockolin.app"}}\t{{.Label "dockolin.repo"}}\t{{.Status}}'
```

**Networks.** Each app has `shop-previews` and `shop-long-lived`, on subnets
of its own:

```sh
docker network inspect shop-previews shop-long-lived \
  --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'
```

**Newts.** `shop-newts-previews-1` serves the site `shop-previews`, and
`shop-newts-long-lived-1` the site `shop-long-lived`. Their own logs say
whether they reach Pangolin:

```sh
docker logs --tail 50 shop-newts-previews-1
```

Their settings are `newts/shop-previews.env` and `newts/shop-long-lived.env`
in the secrets directory (see
[The secrets directory](server-setup.md#the-secrets-directory)). They hold
the Newt's secret: don't paste them anywhere.

**Data volumes and Snapshots.** Each installation keeps its data in
`shop-<environment>-data`, labelled with its environment:

```sh
docker volume ls --filter label=shop.long-lived.environment
docker run --rm --pull never -v shop-production-data:/data dockolin-agent ls -l /data/snapshots
```

The second command runs `ls` in the agent's own image, which is already on
the server. Each Snapshot is `snapshots/<deployment ID>.db` (`sqlite`) or
`snapshots/<deployment ID>.dump` (`postgres`): the data as it was just before
that Deployment was deployed. A file named `restoring` or `reset` there is a
mark of a restore or a Reset under way: see
[Restoring a Snapshot by hand](#restoring-a-snapshot-by-hand).

**Rendered Compose files.** The agent renders each project's template into a
Compose file, which every `docker compose` it runs for that project uses. They
are in `/tmp/dockolin` inside the agent's container, as
`<project>.<hash>.json`, and are removed after an hour:

```sh
docker exec dockolin-agent-1 ls -l /tmp/dockolin
docker exec dockolin-agent-1 cat /tmp/dockolin/shop-production.<hash>.json
```

They show exactly what the agent ran: images by digest, labels, limits and
networks. `/tmp` is the container's tmpfs, so they are gone after a restart.

## Troubleshooting

Find the line in the log, then its cause and fix below. Most lines name the
app or project they block; the rest of the server goes on.

### The agent won't start

```text
Can't start: GITHUB_APP_ID is not set. Run bootstrap.
```

On start the agent checks its settings and secrets, and exits with
`Can't start: …` when one is missing or malformed. The container's
`restart: unless-stopped` then starts it again, so `ps` shows it
`Restarting`. The rest of the line says what is wrong: an empty or
non-numeric `GITHUB_APP_ID`, an empty `PANGOLIN_API_URL` or `PANGOLIN_ORG_ID`,
a bad `NEWT_ENDPOINT` or `DOCKOLIN_REPO`, a missing, empty or unreadable
`github-app-key`, `pangolin-api-key` or `age-key`, or a GitHub App key that
can't sign. A missing `ghcr-token` file stops the container from being made
at all: Compose fails with `bind source path does not exist: …/ghcr-token`. Run `./bootstrap` again, then
`docker compose -f agent.compose.yaml up -d --force-recreate`. See
[The agent's settings](server-setup.md#the-agents-settings) for each setting's
rule.

If `up` itself fails on the bind mount of `newts`, the secrets directory
isn't where Compose looks: run `bootstrap` and `docker compose` as the same
user, or export the same `DOCKOLIN_SECRETS` for both. `sudo` changes `HOME`,
and with it the default `~/.config/dockolin`.

A start makes no call to GitHub or Pangolin. A wrong but numeric App ID, an
App that isn't installed, or a wrong Pangolin URL or key only shows in the
loop's lines below.

### The GitHub App

```text
Couldn't list the repos the GitHub App is installed on, so the last list stands, and no app is counted down or torn down: GitHub App GET /app/installations?per_page=100&page=1: HTTP 401 …
```

GitHub refused the App's token. `GITHUB_APP_ID` is another App's, or
`github-app-key` is another App's key. The self-update line below then fails
the same way on every loop, with `HTTP 401`. Check the ID on the App's settings
page, run `./bootstrap` again, and recreate the agent (the key alone is read
on every use; the ID only on start). Until a listing works, the agent deploys
the apps of its last good listing, which is none after a start, and tears
nothing down.

```text
Self-update: couldn't fetch you/dockolin's main, trying again next loop: The GitHub App 123456 isn't installed on you/dockolin, or can't see it: GitHub App GET /repos/you/dockolin/installation: HTTP 404 …
```

The App isn't installed on the agent repo, or `DOCKOLIN_REPO` names a repo
that isn't your fork. Add the fork to the App's installation (see
[Registering the App](github-app.md#registering-the-app)), or fix
`DOCKOLIN_REPO` and recreate the agent. This line repeats every loop. It
doesn't stop deploys, but the agent doesn't update itself until it is gone.

```text
Self-update to main 1a2b3c4 failed: the helper exited 1. Keeping this agent, and not trying main 1a2b3c4 again
```

The build of that `main` failed. The `[self-update]` lines before it say why.
The agent keeps running the old build and tries again on the next commit to
`main`, or after a restart. See [Self-update](github-app.md#self-update).

```text
Self-update to main 1a2b3c4 failed: an earlier dockolin-updater is still running. Keeping this agent, and not trying main 1a2b3c4 again
dockolin-updater is still running after 5 minutes: leaving it, to be removed on the next start
```

A self-update helper is stuck. The agent never removes a running helper
itself. Look at it, then remove it:

```sh
docker logs dockolin-updater
docker rm -f dockolin-updater
```

### A repo that isn't deployed

```text
you/shop: no .dockolin/deploy.yaml on main, so it isn't an app
you/shop: no main, so it isn't an app
```

The repo is installed, but has no deploy config on a branch named `main`, or
no `main` at all. The agent reads apps only from `main`. Expected for the
fork itself.

```text
you/shop: the deploy config at main 9f8e7d6 is refused, so nothing of it is deployed until main fixes it: …
shop: the deploy config at main 9f8e7d6 is refused, so nothing of you/shop is deployed until main fixes it: …
```

The config, or a template beside it, breaks a rule, which the end of the line
names. Fix it on `main`; the agent reads it again when `main` moves. Nothing
already running is stopped or torn down meanwhile. See
[The config](deploy-config.md#the-config) and
[The rules a template keeps](deploy-config.md#the-rules-a-template-keeps).

```text
you/shop: couldn't read its main, so its deploys wait: …
shop: couldn't read its templates at main 9f8e7d6, so its deploys wait: …
```

GitHub didn't answer, or the token couldn't be minted. These repeat every
loop while they last and usually pass by themselves.

```text
shop: nothing of you/shop is deployed while you/shop-v2 claims the name shop too
shop: nothing of you/shop is deployed while you/shop-v2's domain example.com overlaps its domain shop.example.com
shop: nothing of you/shop is deployed while you/old-shop holds the name shop
```

Two installed repos want the same app name, or overlapping domains, and both
wait (or the one that doesn't hold the name already). Set `name` or `domain`
in one of them, or remove one from the App's installation. See
[The app's name](deploy-config.md#the-apps-name).

```text
shop: the deploy config at main 9f8e7d6 can't be deployed, so nothing of you/shop is: Pangolin has no domain shop.example.com
```

Pangolin's org has no domain whose base domain is exactly the config's
`domain`. Add it under **Domains** in Pangolin; the agent asks again every
loop. See
[6. DNS, certificates and the domain in Pangolin](adding-an-app.md#6-dns-certificates-and-the-domain-in-pangolin).
The agent remembers a domain's ID once found, so if you delete and add the
domain again in Pangolin, restart the agent.

### Pangolin

```text
Loop failed: Pangolin GET /org/my-org/public-resources?page=1&pageSize=100: HTTP 401 …
shop: couldn't find or make its Pangolin sites, so its deploys wait: Pangolin GET /org/my-org/site/shop-previews: HTTP 401 …
shop: couldn't ask Pangolin for its domain, so its deploys wait: …
```

An HTTP 401 or 403 is the key: wrong, revoked, of another org, or missing an
action (see [The API key's permissions](server-setup.md#the-api-keys-permissions)).
The key is read only on start, so after `./bootstrap`, recreate the agent with
`docker compose -f agent.compose.yaml up -d --force-recreate`. No answer, or
a 5xx, is Pangolin or the network, and passes by itself. The sites line is
logged once while it lasts; the others on every loop. A failed listing of
resources fails the whole loop, since every app's routing depends on it.

```text
shop: couldn't find or make its Pangolin sites, so its deploys wait: the Pangolin site shop-previews is a wireguard site, not a Newt site: delete it, and the agent makes it again
shop: couldn't find or make its Pangolin sites, so its deploys wait: the Pangolin site shop-previews has no Newt: delete it, and the agent makes it again
```

A site with the app's site name exists but isn't one the agent can use. Delete
it in Pangolin; the next loop makes it again.

```text
shop-production: shop.example.com is held by the Pangolin resource shop (34), which the agent doesn't own, so the installation waits
shop-production: shop.example.com is held by a Pangolin resource of another org, which the agent doesn't own, so the installation waits
```

A resource the agent didn't make, or that doesn't target the app's long-lived
site, already sits at the installation's host. The installation waits, and
its Deployments are left as they are. Delete that resource in Pangolin (or
move it to another host); the agent makes its own on the next loop and logs
`shop-production: made its Pangolin resource at shop.example.com, on site shop-long-lived`.

```text
shop-pr-12: deploy of 9f8e7d6 failed: Pangolin: host taken
```

The same for a Preview: a resource the agent doesn't own is at
`pr-12.shop.example.com`. Delete it, then push to the pull request (or
dispatch the Slug again). See
[What the agent makes for the app](adding-an-app.md#what-the-agent-makes-for-the-app)
for which resources the agent treats as its own.

```text
shop-pr-12: Pangolin: …
shop-pr-12: trying Pangolin again in 5 s
```

The Preview is up and healthy, but Pangolin didn't answer. The agent tries
again after 5, 15, 30, 60, 60 and 60 seconds, then fails the deploy with
`Pangolin: couldn't create the resource`, with ` (HTTP <code>)` after it
when Pangolin answered. Any other HTTP error fails it at once, the same way,
and an HTTP 409 with `Pangolin: host taken`.

```text
shop-edge: couldn't update its Pangolin resource's target, so it routes as before: …
```

The agent couldn't bring a resource's target in line with `route`. It tries
again on the next full loop, about every 20 loops. Usually the key lacks
`listTargets` or `updateTarget`. See [The route](deploy-config.md#the-route).

### Networks and Newts

```text
shop: couldn't bring up its networks and Newts, so its deploys wait: no /26 is free in 172.31.0.0/16 for shop-previews: other_default holds 172.31.0.0/16, though the range is kept for apps' networks (docs/deploy-config.md#each-apps-subnets)
```

A network that isn't an app's takes part of `172.31.0.0/16`, the range kept
for apps' networks. Usually Docker's default address pools gave it out.
Set the pools as [2. Docker's address pools](server-setup.md#2-dockers-address-pools)
says, then remove or recreate the network the line names. Without a holder in
the line, the range is full of apps' networks.

```text
shop: couldn't bring up its networks and Newts, so its deploys wait: its previews Newt's settings /run/secrets/newts/shop-previews.env are missing
```

The Newt's settings went missing between the agent making them and bringing
the Newt up. The next loop re-keys the site and writes them again.

**A Newt that doesn't connect.** Pangolin shows the site offline, and the
app's URLs don't answer. Read the Newt's log (`docker logs
shop-newts-previews-1`). If it can't reach Pangolin, check `NEWT_ENDPOINT`
in `agent.env` and that the server reaches it. If Pangolin refuses its
secret, for example after someone regenerated it in Pangolin's UI, delete its
settings file, `newts/shop-previews.env` in the secrets directory. The next
loop gives the site a new secret, writes the file again and recreates the
Newt:

```text
shop: re-keyed its Pangolin site shop-previews (12), since its Newt's settings were missing, and wrote them
```

The agent brings `shop-newts` up on every loop, so a Newt you stop by hand
starts again.

### Images

```text
shop-pr-12: couldn't look up the images of 9f8e7d6, so they count as not ready: GHCR token for you/shop-api: HTTP 401. Is the package public? For a private one, set ghcr-token with bootstrap
```

Without a GHCR token, the agent reads GHCR anonymously, so every image in
`services` must be a public package. Make it public in the package's
**Package settings → Change visibility**, or set a GHCR token (see
[Private images](server-setup.md#private-images)).

```text
shop-pr-12: couldn't look up the images of 9f8e7d6, so they count as not ready: GHCR you/shop-api:pr-12-9f8e7d6…: HTTP 403. Can ghcr-token read the package? It needs read:packages, and its user access to the package
```

The server has a GHCR token, but it can't read this package: it lacks the
`read:packages` scope, or its user can't read the package. A `HTTP 401` with
`Is ghcr-token a valid personal access token (classic)?` instead means GHCR
didn't take the token at all: it expired, was revoked, or isn't a classic
one. Run `./bootstrap` again with a new one.

**A Deployment stays `queued`, "waiting for images of …".** Not every image
in `services` has the tag the agent looks for: `pr-<N>-<full sha>` for a PR
Preview, `slug-<slug>-<full sha>` for a Slug Preview. Check that the images
workflow ran and pushed every service for that commit. A PR Preview waits for
them as long as the pull request is open. A Slug Preview's Deployment fails
with `images never arrived, dispatch again` after an hour. See
[Deployments](deployments.md).

**A Deployment stays `queued`, then deploys later.** The agent runs at most
one deploy per loop, across every app. See
[Order and throughput](deployments.md#order-and-throughput).

### Deploys

```text
shop-pr-12: health check exited 7: …
shop-pr-12: deploy of 9f8e7d6 failed: health check failed (exited 7)
```

The health check didn't pass within 15 tries, a second apart, each with 30
seconds to answer. The lines before it, and the project's own logs, say why:

```sh
docker logs shop-pr-12-web-1
```

A failed Preview is left stopped, so you can read its logs, and is never
tried again: push again, or dispatch the Slug again. A failed upgrade of an
installation is rolled back (see [Snapshots](deploy-config.md#snapshots)); a
failed first boot is removed, data volume and all. See
[The health check](deploy-config.md#the-health-check).

```text
shop-production: deploy of 9f8e7d6 failed: health reports wrong commit 1a2b3c4
```

The health check's output says the app runs another commit than the one
deployed. The image doesn't carry the commit it was built from, or the
template passes in another. `(none)` means the output had no such field.

```text
shop-production: deploy of 9f8e7d6 failed: api not running after 60 s
shop-production: deploy of 9f8e7d6 failed: migrate exited 1
```

A service of the template didn't start (or isn't `healthy`) within 60
seconds, or a lifecycle command failed. Read the `[shop-production up]` or
`[shop-production migrate]` lines above, or the service's logs
(`docker logs shop-production-api-1`).

```text
shop-pr-12: deploy 9f8e7d6 skipped: it counted on the Preview of PR 9 being gone
```

The deploy needed room that an eviction or teardown was to make, and that
failed. The line before it says why. The deploy runs on a later loop.

### Secrets

```text
shop: .dockolin/secrets.lock.yaml at main 9f8e7d6 lacks SHOP_PREVIEW_PASSWORD, which its config names: run the secrets workflow
shop: main 9f8e7d6 has no .dockolin/secrets.lock.yaml, which the secrets its config names come from: run the secrets workflow
```

Logged when the agent reads a new `main`. The app still deploys, but a
command that needs a missing secret fails its deploy, under the project and
the command's name, with the same text on the Deployment after `<command>: `:

```text
shop-pr-12 setup: SHOP_PREVIEW_PASSWORD isn't in .dockolin/secrets.lock.yaml: run the secrets workflow
shop-pr-12 setup: .dockolin/secrets.lock.yaml is encrypted to another key: run the secrets workflow with this server's recipient, age1…
```

Run the app's secrets workflow (with this server's recipient for the last
line) and merge its pull request. See [The lock](secrets-workflow.md#the-lock).

```text
shop-pr-12: deploy of 9f8e7d6 failed: setup: a secret is missing, see the agent's log
```

The server's own key, `age-key`, couldn't be read. The line before it says
why. See [The server's key](secrets-workflow.md#the-servers-key).

### Teardown

```text
shop: couldn't finish its teardown, so it is tried again next loop: shop-long-lived still has debug-shell on it, which aren't its Newts
```

A container that isn't one of the app's Previews, installations or Newts,
such as one someone started or connected by hand, is still on one of the
app's networks. Disconnect or remove it (`docker rm --force debug-shell`),
and the next loop finishes the teardown. Any other step that fails, such as Pangolin not
answering, is tried again the same way. See
[Removing an app](adding-an-app.md#removing-an-app).

## Restoring a Snapshot by hand

A failed rollback leaves the installation stopped, with
`…, restore failed, stopped` or `…, rollback failed, stopped` on its
Deployment. A restore that failed or was cut short leaves the mark
`snapshots/restoring` in the data volume, and every deploy after it stops at
its Snapshot with `an earlier restore didn't finish, stopped`. The agent
never tries a restore again by itself. See
[When a restore fails](deploy-config.md#when-a-restore-fails).

You can also restore a Snapshot by hand to undo what a deploy did to the
data, such as a bad migration that passed the health check.

Each Snapshot holds the data from just before its Deployment. To go back to
the data before Deployment `2345678901`, restore `snapshots/2345678901.db` (or
`.dump`). The examples restore `shop-production`. Do it while no Deployment of
that environment is waiting, so the agent doesn't deploy in the middle.

The commands run the agent's own Snapshot script, from its image, as the agent
does: with only the data volume mounted, no network, and as the snapshot
`user` of the deploy config (`1000:1000` and `999:999` below are the
defaults). The script puts the data back under the restore mark, and removes
the mark, and any Reset mark, when it is done.

### SQLite

1. Stop the installation, so nothing writes to the database:

   ```sh
   docker stop $(docker ps --quiet --filter label=com.docker.compose.project=shop-production)
   ```

2. List the Snapshots, and pick one:

   ```sh
   docker run --rm --pull never -v shop-production-data:/data dockolin-agent ls -l /data/snapshots
   ```

3. Restore it, with the `database` of the deploy config:

   ```sh
   docker run --rm --pull never --network none --read-only --tmpfs /tmp --cap-drop ALL \
     --security-opt no-new-privileges:true --user 1000:1000 \
     -v shop-production-data:/data \
     dockolin-agent bun agent/snapshot.ts --database shop.db restore 2345678901
   ```

   It prints `restored snapshots/2345678901.db`. It copies the Snapshot over
   `shop.db`, removes `shop.db-wal` and `shop.db-shm`, and removes the marks.
   Only the database file is restored: uploads and other files in the volume
   stay as they are.

4. Check that `restoring` is gone from `/data/snapshots` (the command of step
   2).

### Postgres

The database's own tools run in the installation's Postgres service. The
examples use the deploy config's `service: db`, `database: shop` and
`role: shop`, with `data` mounted at `/var/lib/postgresql/data`, as
[Postgres](deploy-config.md#postgres) shows.

1. Stop every service but the database. List the installation's running
   containers, then stop all of them except `shop-production-db-1`:

   ```sh
   docker ps --filter label=com.docker.compose.project=shop-production --format '{{.Names}}'
   docker stop shop-production-api-1 shop-production-web-1
   ```

2. Mark the restore. This checks that the dump exists, writes
   `snapshots/restoring`, and prints `restoring snapshots/2345678901.dump`:

   ```sh
   docker run --rm --pull never --network none --read-only --tmpfs /tmp --cap-drop ALL \
     --security-opt no-new-privileges:true --user 999:999 \
     -v shop-production-data:/data \
     dockolin-agent bun agent/snapshot.ts --postgres restore 2345678901
   ```

3. Start the database, and wait until `docker ps` shows it `healthy`:

   ```sh
   docker start shop-production-db-1
   ```

4. Drop the database, closing its connections, and restore it from the dump:

   ```sh
   docker exec shop-production-db-1 dropdb --username shop --no-password --if-exists --force shop
   docker exec shop-production-db-1 pg_restore --username shop --no-password \
     --create --exit-on-error --dbname postgres /var/lib/postgresql/data/snapshots/2345678901.dump
   ```

5. End the restore, which removes the marks and prints `restored`:

   ```sh
   docker run --rm --pull never --network none --read-only --tmpfs /tmp --cap-drop ALL \
     --security-opt no-new-privileges:true --user 999:999 \
     -v shop-production-data:/data \
     dockolin-agent bun agent/snapshot.ts --postgres restored
   ```

If step 4 fails, the mark stays, and no deploy runs on the half-restored
database. Fix the cause and run steps 4 and 5 again.

### Only the mark

When a restore was cut short but you have checked the data and it is fine,
remove the mark alone:

```sh
docker run --rm --pull never -v shop-production-data:/data dockolin-agent rm /data/snapshots/restoring
```

### After the restore

The agent does nothing for an installation whose newest Deployment has
ended, so it stays stopped. To bring it back, create a new Deployment of the
build you want to run, usually the last one that succeeded (see
[Long-lived installations](deployments.md#long-lived-installations)). The
agent deploys it as an upgrade: it takes a Snapshot of the data you put back,
runs `beforeStart`, starts the services and checks their health.

To start the containers as they were instead, without a deploy:

```sh
docker start $(docker ps --all --quiet --filter label=com.docker.compose.project=shop-production)
```

They then run whatever images they last ran, which after a failed rollback
may not be the ones the newest successful Deployment names.

## Restarting, rebooting and Docker upgrades

**Restarting the agent is safe at any time:**

```sh
docker compose -f agent.compose.yaml restart agent
```

It finds everything again from Docker's labels, GitHub's Deployments and
Pangolin's sites and resources. What lives only in its memory, and what a
restart does to it:

| In memory                                   | After a restart                                                                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| The 24-hour countdown of an app's teardown  | Starts again from 24 hours, which only delays the teardown.                                                                        |
| The `main` commits whose self-update failed | Forgotten, so the agent tries the current `main` again.                                                                            |
| Each app's domain ID in Pangolin            | Looked up again.                                                                                                                   |
| Which refusals it has logged                | Each one that still holds is logged again, once.                                                                                   |
| A deploy under way                          | Its Deployment stays `in_progress`, and the next loop confirms the Preview if it already runs at that commit, or deploys it again. |

The full list is in [No state of its own](how-it-works.md#no-state-of-its-own).

A restart in the middle of a restore leaves its mark: see
[Restoring a Snapshot by hand](#restoring-a-snapshot-by-hand).

`restart` keeps the container, and with it the commit the agent was built
from. `docker compose -f agent.compose.yaml up -d --build`, run by hand, makes
a new one that doesn't know its commit, so it rebuilds itself onto `main` on
its first loop. That is expected. Settings in `agent.env` and the Pangolin key
need `up -d --force-recreate`: see
[Changing a setting or rotating a key](server-setup.md#changing-a-setting-or-rotating-a-key).

**A reboot, or a restart or upgrade of Docker,** stops every container. The
agent and each app's Newts have `restart: unless-stopped`, so Docker starts
them again. Previews and installations come back only when their template
sets `restart: unless-stopped` on every service: the agent never starts a
stopped container by itself.

- A Preview that doesn't come back loses its Pangolin resource on the next
  loop, and stays down until the pull request gets a new push, or the Slug a
  new dispatch.
- An installation that doesn't come back stays down, with its resource in
  place, until you start its containers or create a new Deployment.

To find what didn't come back after a reboot:

```sh
docker ps --all --filter status=exited --format '{{.Names}}\t{{.Status}}'
```

## Cleaning up by hand

The agent cleans up after itself: a Preview's teardown removes its
containers, networks, volumes and images, and an installation's successful
deploy removes the images of its older deploys that nothing else needs. A few
things are left to you.

**Old images and build cache.** Each self-update builds a new
`dockolin-agent`, and the old one is left untagged. Remove untagged images
and unused build cache now and then:

```sh
docker image prune
docker builder prune
```

Avoid `docker image prune --all` on a schedule: it also removes the images
the agent keeps for an installation's rollback, which no container uses.

**Data volumes after a teardown.** A torn-down app's installations keep
their data volumes, with their Snapshots, and the agent's last line names
them. To keep a copy of the Snapshots before you remove a volume:

```sh
docker run --rm --pull never -v shop-production-data:/data -v "$PWD":/out \
  dockolin-agent cp -r /data/snapshots /out/shop-production-snapshots
docker volume rm shop-edge-data shop-production-data
```

**An environment or pool that left the deploy config.** The agent only looks
at the environments and pools the config names, so one you remove keeps
running as it was, with its data volume and its Pangolin resource. For an
environment `staging`:

```sh
docker rm --force $(docker ps --all --quiet --filter label=com.docker.compose.project=shop-staging)
docker network rm $(docker network ls --quiet --filter label=com.docker.compose.project=shop-staging)
docker volume rm shop-staging-data
```

Then delete the resource `shop-staging` in Pangolin. Do the same for the
projects of a removed Preview pool, `shop-pr-<N>` or `shop-slug-<slug>`,
removing their volumes with
`docker volume rm $(docker volume ls --quiet --filter label=com.docker.compose.project=shop-pr-12)`,
and their Pangolin resources, which are named after the project.

**An app, when the agent is gone.** With the agent running, remove the repo
from the App's installation and let it tear the app down (see
[Removing an app](adding-an-app.md#removing-an-app)). Without it, do what the
teardown does, in the same order, so the Newts, the app's record, go last:

1. List the app's Compose projects:

   ```sh
   docker ps --all --format '{{.Label "com.docker.compose.project"}}' | sort -u | grep '^shop-'
   ```

2. For each one but `shop-newts`, such as `shop-pr-12`, `shop-edge` and
   `shop-production`, remove its containers, networks and volumes. An
   installation's data volume isn't the project's, so this keeps it:

   ```sh
   p=shop-pr-12
   f="label=com.docker.compose.project=$p"
   docker ps --all --quiet --filter "$f" | xargs -r docker rm --force
   docker network ls --quiet --filter "$f" | xargs -r docker network rm
   docker volume ls --quiet --filter "$f" | xargs -r docker volume rm
   ```

3. In Pangolin, delete the resources on the sites `shop-previews` and
   `shop-long-lived`, then both sites.
4. Remove the Newts and the app's networks the same way, with `p=shop-newts`,
   then the Newts' settings:

   ```sh
   rm -f "${DOCKOLIN_SECRETS:-$HOME/.config/dockolin}"/newts/shop-*.env
   ```

5. Remove the data volumes, `shop-<environment>-data`, once you no longer
   need them.

The app's GHCR images and GitHub Deployments, its domain in Pangolin, DNS and
certificates are never the agent's to remove: delete them where they live.

Don't remove an app's Newts by hand while the agent runs. They are the
agent's record of the app on the server: while its repo is installed, the
agent brings them back on the next loop, and once its repo has left, the
agent forgets the app, and never tears down what is left of it.

To remove dockolin itself from the server, see
[Removing dockolin from a server](server-setup.md#removing-dockolin-from-a-server).
