# Contributing

## Reporting bugs

Open an issue using the [bug report template](.github/ISSUE_TEMPLATE/bug_report.md).  
Include the output of `cc-router status --json` and your OS/Node version.

## Proposing features

Open an issue using the [feature request template](.github/ISSUE_TEMPLATE/feature_request.md) before writing code — this avoids duplicate work.

## Development setup

You need Node.js 22 or newer and pnpm 11. The repository pins pnpm in
`package.json` (`packageManager`) and commits `pnpm-lock.yaml`; build scripts of
dependencies are allowed or blocked in `pnpm-workspace.yaml` (`allowBuilds`).
Use pnpm rather than npm so the lockfile and that allowlist apply. To get pnpm,
run `corepack enable` where Corepack is available, or `npm install -g pnpm@11`.

```bash
git clone https://github.com/Timo972/cc-router.git
cd cc-router
pnpm install

# Run in dev mode (tsx, no build step)
pnpm dev --help

# Build
pnpm run build

# Type-check only (no emit)
pnpm run lint

# Tests
pnpm test
```

## Code conventions

- **TypeScript strict mode** — no `any` except where unavoidable, no `@ts-ignore`
- **ESM throughout** — imports use `.js` extension on relative paths
- **No shell injection** — use `execFile` with argument arrays, never `exec` with string interpolation
- **Atomic file writes** — use `writeFileSync(.tmp)` + `renameSync` for anything that stores credentials
- **No global side effects on import** — only `startServer()` and similar explicit calls should do I/O

## Pull request process

1. Fork, create a branch (`fix/token-refresh-lock`, `feat/windows-service`)
2. Make your changes with tests where applicable
3. `pnpm run lint`, `pnpm run build` and `pnpm test` must pass. CI runs them on
   Linux, macOS and Windows with Node 22, 24 and 26.
4. Open a PR against `main` using the PR template
5. One approving review required before merge

## Releasing (maintainers)

Releases are tag-driven. Pushing a `v*` tag runs
[`.github/workflows/release.yml`](.github/workflows/release.yml), which tests
exactly that tag and publishes it to npm.

1. Move the entries under `[Unreleased]` in `CHANGELOG.md` into a section for
   the new version, set the same version in `package.json`, and merge that
   commit to `main`.
2. Tag the merged commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag v0.14.0
   git push origin v0.14.0
   ```

The workflow then:

- checks that the tag is on `main`, and stops within seconds if it is not
- type-checks, builds and tests the tagged commit on Linux, macOS and Windows.
  Nothing is published unless all three pass.
- sets `package.json` to the tag's version for the build. The tag is the source
  of truth, so a forgotten bump cannot block a release, but keep `main` in sync.
- picks the npm dist-tag from the version: `0.14.0` is published as `latest`,
  `0.14.0-rc.1` as `rc`, so a prerelease never becomes the default install
- builds again from the frozen lockfile and publishes with `pnpm publish` through
  npm Trusted Publishing (OIDC). There is no npm token in the repository.

If a run fails before it reaches npm, publish the existing tag again from the
Actions tab: **Release** → **Run workflow**, with the tag (for example
`v0.14.0`) as input. Publishes run one at a time, so two tags never race for a
dist-tag.
