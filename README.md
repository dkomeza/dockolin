# dockolin

The pull agent that deploys apps' Previews and long-lived environments onto the
home server. It was moved out of [dkomeza/banki](https://github.com/dkomeza/banki),
where it lived in `deploy/preview/`, with its git history, so that one agent can
deploy more than one app.

It deploys nothing yet: banki still runs its own copy until the cut-over.

Its docs come later (BAN-114).

## Checks

```sh
bun install
bun run typecheck
bun run lint
bun run format:check
bun run test
```
