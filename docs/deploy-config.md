# The deploy config

Each app that the agent deploys keeps a deploy config on its `main`:
`.dockolin/deploy.yaml`, with its Compose templates beside it. The agent reads
them on every loop, from `main` only and never from a pull request's branch, so
a pull request can't change how it is deployed, its own Preview included.

banki's config is the worked example: [deploy.yaml](examples/banki/.dockolin/deploy.yaml),
[preview.compose.yaml](examples/banki/.dockolin/preview.compose.yaml) and
[long-lived.compose.yaml](examples/banki/.dockolin/long-lived.compose.yaml).
`example.test.ts` renders them the way the agent does. It checks that the
result is what banki's own agent ran, so banki's running containers carry on
under the shared agent.

## How the agent reads it

On every loop (every 30 s), for each app:

1. It asks GitHub where the app's `main` is, using the GitHub App's installation
   token for that repo ([github-app.md](github-app.md)).
2. It reads `.dockolin/deploy.yaml` and the templates it names through the
   Contents API, at that one commit, so a loop never mixes two versions. It
   reads them again only when `main` moves.
3. It checks the config and renders each template once with sample values (see
   [Templates](#templates)).

If the config or a template is refused, that app is skipped until `main`
changes, and the agent logs why once:

```text
banki: the deploy config at main 1a2b3c4 is refused, so nothing of dkomeza/banki is deployed until main fixes it: .dockolin/preview.compose.yaml: services.api is refused: it publishes a port
```

Nothing of that app is deployed, torn down or marked meanwhile. Its running
containers keep running. Every other app carries on. If GitHub can't be read,
the agent logs that too, and tries again on the next loop.

## The server's list of apps

Which apps the agent deploys is the server's decision, not any app repo's. The
list is the file `apps` in the agent's secrets directory. `bootstrap` writes it
on its first run with banki's entry. To add an app, edit the file and restart
the agent (`docker compose -f agent.compose.yaml up -d --force-recreate`).

```text
# <name> <owner/repo> <secrets directory in the agent's container> [<network>,...]
banki dkomeza/banki /run/secrets/apps/banki banki-previews,banki-long-lived
```

- **name**: lowercase letters and digits, starting with a letter. Every name
  of the app's objects starts with it: `banki-pr-5`, `banki-edge-data`,
  `banki.preview.sha`. It has no hyphen, so one app's `<name>-` prefix is never
  the start of another's. It sits in the server's list and not in the app's
  config, so one app's repo can't name itself after another and take over its
  containers.
- **owner/repo**: the app's GitHub repo. The GitHub App must be installed on it.
- **secrets directory**: where the app's own secret files are, inside the
  agent's container. Seed commands read their secrets from there (see
  [Seed commands](#seed-commands)). It must never hold the agent's own
  secrets, so `/run/secrets` itself, or any directory above it, stops the
  agent on start. If it did, a seed command could hand the GitHub App's key to
  the app's containers. banki's files are compose secrets that
  `agent.compose.yaml` mounts under `/run/secrets/apps/banki`. Until bootstrap
  does it for every app (BAN-113), another app's directory is mounted the same
  way, by hand.
- **networks** (optional): the external networks the app's templates may
  join, separated by commas, such as the network of the app's Previews' Newt.
  A template that joins any other external network is refused, so one app's
  repo can't put its containers on another app's network, or on the agent's.

The agent also refuses an app whose domain is the same as an earlier app's, or
is under it or above it. Two such apps would each own the other's Pangolin
resources.

## The config

Unknown keys are refused anywhere in the file, so a typo fails loudly. The
agent never ignores it.

| Field       | Required         | What it says                                                                                     |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| `domain`    | yes              | Previews live at `pr-<N>.<domain>` and `<slug>.<domain>`.                                        |
| `services`  | yes              | The images CI builds, one per service: `<name>: { image: ghcr.io/<owner>/<name> }`, with no tag. |
| `route`     | yes              | `{ service, port }`: the container and port that Pangolin routes a Preview's host to.            |
| `health`    | yes              | `{ service, command, commit? }`: see [The health check](#the-health-check).                      |
| `previews`  | one of these two | The Preview pools: see below.                                                                    |
| `longLived` | one of these two | The long-lived installations: see below.                                                         |

Every service that the config names (in `route`, `health` or a seed command)
must be in the template it runs in.

### `previews`

| Field      | Required | What it says                                                                                |
| ---------- | -------- | ------------------------------------------------------------------------------------------- |
| `template` | no       | The Preview template's path in the repo. Default `.dockolin/preview.compose.yaml`.          |
| `seed`     | no       | Commands run on every fresh Preview, before it starts: see [Seed commands](#seed-commands). |
| `pr`       | one of   | PR Previews: `environment`, `cap`, `idleDays`, `resources`.                                 |
| `slug`     | the two  | Slug Previews (ADR-0011): `environment`, `cap`, `reserved`, `resources`.                    |

- `environment`: the GitHub Deployments environment, such as `preview` or
  `slug-preview`. The agent creates a PR Preview's Deployments itself. An app's
  slug-preview workflow creates the Slug Previews' Deployments, with the
  payload `{ slug, ref, sha, ttlHours }`.
- `cap`: how many of the pool's Previews run at once. A deploy into a full
  pool evicts the pool's oldest Preview.
- `idleDays`: a PR Preview is removed this many days after its last deploy.
  Decimals are allowed: `0.01` is about 15 minutes.
- `reserved`: names that no Slug may take, on top of the agent's own list
  (`www`, `api`, `app`, `admin`, `auth`, `mail`, `status`, `preview`,
  `previews`, `edge`, `prod`, `production`, `staging`), the app's own name, and
  the hosts of its long-lived installations.
- `resources`: the memory and CPU limits of each built service, as
  `<service>: { memory: 128m, cpus: 0.5 }`. Memory is whole `m` or `g`, at
  least `6m`.

### `longLived`

| Field          | Required | What it says                                                                                    |
| -------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `template`     | no       | The long-lived template's path in the repo. Default `.dockolin/long-lived.compose.yaml`.        |
| `snapshot`     | yes      | `sqlite` or `postgres`, with their fields: see [Snapshots](#snapshots).                         |
| `resources`    | no       | Each built service's limits, as for a Preview pool. The same for every installation.            |
| `environments` | yes      | The installations, in deploy order. When two have a deploy waiting, the first one's goes first. |

Each environment:

| Field        | Required | What it says                                                                                                                                                |
| ------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | yes      | The GitHub Deployments environment, and the installation's name: project `<app>-<name>`, volume `<app>-<name>-data`.                                        |
| `host`       | yes      | The app's domain, or one name under it, such as `edge.<domain>`.                                                                                            |
| `resettable` | no       | Whether a Deployment with `reset: true` in its payload clears the data and seeds it again. Needs a `seed`.                                                  |
| `seed`       | no       | Commands run on its first boot, and after a Reset clears its data.                                                                                          |
| `variables`  | no       | Interpolation variables for its template, such as `RELEASE: "true"`. Uppercase; none of `DOCKOLIN_…`, `COMPOSE_…`, `DOCKER_…`, `PATH`, `HOME` and the like. |

An installation's Deployment carries the images in its payload, as
`{ sha, <service>: <digest>, … }`, with one digest for each built service. A
Deployment with any other payload is marked `failure` with "invalid payload".

## Templates

A template is plain Compose: services, networks, volumes and `x-`
extensions. It holds only what is the app's own: each service's environment,
networks, volumes, tmpfs, `depends_on`, `pids_limit`, and its hardening.

The agent sets the rest itself, after it renders the template:

- **Each built service's image**, pinned by digest: `ghcr.io/<owner>/<name>@sha256:…`.
  A built service's `image` in the template is refused. Any other service, such
  as a database, names its own image.
- **The labels** it finds the project by, on every service and on every network
  and volume the project makes: `<app>.preview.{pr,slug,sha,deployed-at}` and
  `<app>.preview.<service>-digest` for a Preview, and
  `<app>.long-lived.{environment,sha,deployed-at}` and
  `<app>.long-lived.<service>-digest` for an installation.
- **The memory and CPU limits** of each built service, from `resources`. A
  service without a limit, from either the config or the template, is refused.
- **A long-lived installation's data volume**: the template must define a
  volume named `data`, and the agent makes it the external volume
  `<app>-<environment>-data`, which it creates on the first boot. No `down` can
  remove it.

A template may use these variables, and no others, so the agent's own
environment never reaches it:

| Variable                      | Preview template                     | Long-lived template      |
| ----------------------------- | ------------------------------------ | ------------------------ |
| `DOCKOLIN_HOST`               | `pr-<N>.<domain>`, `<slug>.<domain>` | the environment's `host` |
| `DOCKOLIN_SHA`                | the commit it runs                   | the commit it runs       |
| `DOCKOLIN_DEPLOYED_AT`        | when this deploy started (ISO 8601)  | the same                 |
| `DOCKOLIN_POOL`               | `pr` or `slug`                       |                          |
| `DOCKOLIN_KEY`                | the PR number, or the Slug           |                          |
| `DOCKOLIN_ENVIRONMENT`        |                                      | the environment's `name` |
| the environment's `variables` |                                      | as the config sets them  |

### The rules a template keeps

The agent runs as root against the host's Docker, and it renders the template
in its own container. So a template is refused, and its app stops, when it
breaks any of these rules.

Before rendering, the agent refuses anything that would make Compose read a
file in the agent's container, or that would reach outside the project:

- `build`, `env_file`, `label_file`, `extends`, `secrets` and `configs`, on a
  service or at the top level, and `include` and `name` at the top level;
- `container_name`, `volumes_from`, `privileged`, `cap_add`, `devices`,
  `network_mode`, `pid`, `ipc`, `uts`, `userns_mode`, `cgroup`, `cgroup_parent`
  and `ports`;
- a volume with a `name`, a `driver`, `driver_opts` or `external`. Any of these
  could reach another project's data or a host path;
- a network of the project's own with a `name`, a `driver` or `driver_opts`.

After rendering, it refuses every service that doesn't keep the same hardening
as banki's containers:

- no published port: Pangolin routes to the container by name;
- `read_only: true`;
- `security_opt: [no-new-privileges:true]`, and nothing that turns a
  confinement off (`seccomp=unconfined`, `apparmor=unconfined`,
  `label=disable`);
- `cap_drop: [ALL]`, and no `cap_add`;
- no mount but the project's own volumes and tmpfs. Even a relative path
  renders as a bind mount of the agent's files, so it is refused;
- no external network but those its line in the server's list of apps names,
  such as banki's `banki-previews`.

## Seed commands

A seed is a list of commands, each run in a one-off container of its service
(`docker compose run --rm -T <service> …`), in order:

```yaml
seed:
  - name: setup
    service: api
    command: [bun, run, banki, setup, --email, { secret: preview-email }, --password-stdin]
    stdin: { secret: preview-password }
```

`{ secret: <file> }` is replaced by that file of the app's secrets directory
when the command runs. A secret in `stdin` goes nowhere else. Put real secrets
there, never in `command`, which shows in `docker inspect` and `ps`. A failed
command fails the deploy with `<name> exited <code>`. Without a name, a command
is `seed 1`, `seed 2` and so on.

## The health check

After `up`, the agent runs `health.command` inside `health.service`
(`docker compose exec -T`), so it checks the app from within its own network
without the agent joining it. It must exit 0 within 15 tries, a second apart.
With `commit: <field>`, it must also print JSON whose `<field>` is the commit
that was deployed, so a stale container can't pass for a new one.

## Snapshots

Before each deploy of an installation that already has data, the agent stops
its services and takes a Snapshot. If the migration or the health check fails,
it restores the Snapshot and the previous images (ADR-0017). The last five
Snapshots are kept, whatever the strategy, in `snapshots/` in the data volume.

| Strategy   | Fields                                                                                                                                                                                        | What it does                                                                                                                                                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sqlite`   | `database`: the file at the data volume's root; `user`: the `uid:gid` that owns it (default `1000:1000`)                                                                                      | `VACUUM INTO` `snapshots/<deployment>.db`; a restore copies it back. Uploads and other files stay in place.                                                                                                                         |
| `postgres` | `service`: the template's Postgres service; `database`: the app's database; `role`: the role that owns it (default `postgres`); `user`: the `uid:gid` the service runs as (default `999:999`) | `pg_dump` in custom format to `snapshots/<deployment>.dump`; a restore drops the database, closing its connections, and recreates it from the dump with `pg_restore --create`. The service keeps running while the rest is stopped. |

The Snapshot's files and marks are kept by a one-off container of the agent's
own image, with only the installation's volume mounted, no network and a
read-only root, as `user`. So a restore works whatever the app's new images
do, the ones that just failed included.

### Postgres

The database's own work runs in the template's Postgres service, with
`docker compose exec`, over its local socket. So `pg_dump` and `pg_restore`
are always the database's own version, and the agent never joins the
installation's network. A Snapshot is taken from the database the running
version left, as it is, never recreated from the new template; a restore
runs in the database of the version it rolls back to. The service:

- runs its own image, such as `postgres:17` (13 or later), never a built one;
- mounts the volume `data`, with its database in a directory of it, so the
  dumps sit beside it: with Postgres 18's image, mount `data` at
  `/var/lib/postgresql`; before 18, mount it at `/var/lib/postgresql/data` and
  set `PGDATA: /var/lib/postgresql/data/pgdata`;
- runs as `user`, which owns the volume's files: the official image's
  `postgres` is `999:999` (`70:70` in its Alpine variant). Its entrypoint
  can't switch users with every capability dropped, so set the service's own
  `user` to the same;
- lets `role` connect over the local socket without a password, as the
  official image does;
- has a healthcheck, such as `pg_isready`, so the agent knows when it takes
  connections. A template whose Postgres service has no healthcheck, or
  doesn't mount `data`, is refused.

A Reset drops the database and creates it empty, owned by `role`, before the
seed runs. A Postgres major upgrade isn't something a deploy does: the new
major can't start on the old one's data.

```yaml
longLived:
  snapshot:
    strategy: postgres
    service: db
    database: app
    role: app
```

```yaml
services:
  db:
    image: postgres:17
    user: "999:999"
    environment:
      POSTGRES_USER: app
      POSTGRES_DB: app
      POSTGRES_PASSWORD: only-on-the-installation-network
      PGDATA: /var/lib/postgresql/data/pgdata
    volumes:
      - data:/var/lib/postgresql/data
    healthcheck:
      test: [CMD, pg_isready, --username, app, --dbname, app]
      interval: 2s
      retries: 30
    read_only: true
    tmpfs: [/var/run/postgresql, /tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    # Only built services get their limits from the deploy config.
    mem_limit: 256m
    cpus: 0.5
```

### When a restore fails

A failed rollback leaves every service stopped, the database included, so
nothing writes to the data until the Maintainer steps in. Its Deployment says
which part failed: `…, restore failed, stopped` when the Snapshot couldn't be
put back, and `…, rollback failed, stopped` when it was, but the previous
images didn't start on it.

A restore marks itself in the volume, as `snapshots/restoring`, until it
finishes. While that mark is there, the data may be half put back, so every
deploy after it stops at its Snapshot: nothing starts, no Snapshot is pruned,
and its Deployment fails with `an earlier restore didn't finish, stopped`. A
restore also ends any Reset under way, so removing the mark never resumes a
Reset on the data you put back. The
agent never tries the restore again by itself. Once you have checked the data,
or restored a Snapshot by hand, remove the mark, and the next Deployment goes
ahead:

```sh
docker run --rm -v <app>-<environment>-data:/data alpine rm /data/snapshots/restoring
```

## Not yet

- Each app's own Previews and long-lived networks, Newts, Pangolin sites and
  secrets directory: BAN-113. Until then every app's Previews share one
  Pangolin site, and its templates join the networks that `agent.compose.yaml`
  defines.
