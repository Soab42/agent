# Proplay Agent

The Proplay Agent is a standalone service designed to run on a Linux VPS. It communicates with the Proplay Control Plane via WebSockets to execute deployment tasks, manage services, and monitor system health.

## Installation

The recommended installation method is via the `install.sh` script:

```bash
curl -fsSL https://raw.githubusercontent.com/Soab42/agent/main/install.sh | bash -s -- \
  --token "YOUR_AGENT_TOKEN" \
  --control-plane "https://your-control-plane.com" \
  --encryption-key "YOUR_ENCRYPTION_KEY"
```

`--control-plane` is the **control panel** origin (the URL you sign in to), not the
backend API origin. The panel fronts both `/socket.io` and `/api` for the agent, so
that one host is all an agent ever needs — the backend can stay off the public
internet. The "Add server" page fills this in for you.

## Site layout on disk

Each site lives under one root (`/home/<user>/proplay/<domain>` by default):

```
<siteRoot>/
  current -> releases/<id>     atomic symlink; what nginx and PM2 serve
  releases/<id>/               one deploy. A git worktree of shared/repo, with
                               node_modules symlinked into shared/deps
  shared/
    .env  .npmrc  logs/        provisioned once, symlinked into every release
    repo/                      one git clone per site; releases are worktrees
                               of it, so history is stored once
    deps/<lockfile-hash>/      node_modules, shared by every release whose
                               lockfile hashes to the same value
    archives/<id>.tar.gz       pruned releases with no commit to rebuild from
                               (uploads and server-path sources)
```

Only the newest `keepReleases` releases keep their directories. Older
deployments stay in the control plane's history and are rebuilt on demand: a
rollback to one of them dispatches a `RESTORE` task, which checks the recorded
commit out of `shared/repo` (or unpacks its archive) and runs a normal install
and build under the original release id.

`SITE_GC` converts a site that predates this layout: it seeds `shared/repo`,
prunes to `keepReleases`, folds each release's private `node_modules` into
`shared/deps`, and drops the per-release `.git` that the shared clone now
covers. Pass `dry_run` to see what it would reclaim first.

## Security & Encryption

The agent stores sensitive data (like database passwords for query management) in `~/.proplay/db_credentials.json`. 

### Dynamic Key Derivation
To ensure high security, the agent uses a **Dynamic Encryption Key** derived from:
- `ENCRYPTION_KEY`: A global master secret.
- `AGENT_TOKEN`: The unique token assigned to this specific server.

This derivation ensures that even if two servers share the same global key, their local secrets are encrypted with different keys, providing isolation between agents.

## Development

### Prerequisites
- Node.js 22.x+
- Nginx (for site management)
- PM2 (for process management)

### Local Setup
1. Install dependencies: `npm install`
2. Create `.env` file with required variables:
   - `AGENT_TOKEN`
   - `CONTROL_PLANE_URL`
   - `ENCRYPTION_KEY`
3. Run the agent: `npm start`
