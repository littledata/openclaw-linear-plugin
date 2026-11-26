# Per-ticket container execution

Every actionable delivery dispatch runs in a persistent per-ticket Docker
container. Repositories are cloned into writable `/work/<repo>` directories;
gateway credentials and GitHub App private keys remain on the host.

## Build the base image
```
docker build -f docker/worker.Dockerfile -t openclaw-linear-worker:latest .
```
The image contains Node 22, npm, Corepack, git, GitHub CLI (`gh`), ripgrep,
`jq`, Python 3, Codex CLI, and CocoIndex code search (`ccc`). Repository package
managers are selected from `package.json`/lockfiles through Corepack. Ruby,
pnpm, and the CircleCI CLI are not guaranteed. No authentication is baked into
the image.

## How it works
- `src/infra/container-runner.ts` owns lifecycle, repository checkout, command
  execution, Git status, commits, and PR/review publication.
- `src/pipeline/webhook.ts` resolves repositories and starts/reuses the ticket
  container before dispatch.
- `src/pipeline/orchestrator.ts` runs implementation and review phases against
  that container.
- Short-lived GitHub installation tokens are passed only to the trusted Git or
  `gh` command that needs them.
