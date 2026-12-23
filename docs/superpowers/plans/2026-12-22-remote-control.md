# Remote Control (`cc-router rc`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Start a single Claude Code session that talks to Anthropic directly, so Remote Control works while every other session stays on the router.

**Architecture:** `cc-router rc` starts `claude --settings <override> --remote-control`. The override neutralises the two router variables for that process only. Router sign-ins move to a temporary `CLAUDE_CONFIG_DIR`, so they no longer take over Claude Code's own login.

**Tech Stack:** TypeScript (ESM), commander 12, @inquirer/prompts, vitest 4. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-22-remote-control-design.md`

## Global Constraints

- `~/.claude/settings.json` is never written by `cc-router rc`.
- Tokens are never read by `cc-router rc` and never logged anywhere.
- No permission bypass is ever added to the started session.
- macOS keeps today's in-place sign-in and says that the login is shared.
- No em dashes in code, messages, docs or tests.
- Processes start without a shell, through `resolveClaudeCli()`.

## Review Focus

1. PowerShell drops `--` before a script shim sees it: `rc --model opus` must work without `--`. (Task 2)
2. A `--settings` passed by the user would replace the override and send the session back to the router: refuse it with a clear message. (Task 2)
3. Ctrl+C during the sign-in or the session: cc-router must survive it, so cleanup runs and Claude Code handles the key. (Task 1)
4. The login directory cannot be deleted because Windows still holds a file: the new account must not be lost. (Task 3)
5. `ANTHROPIC_MODEL` names a router-only model even though `model` in the settings is fine: fall back too. (Task 2)

---

### Task 1: Direct session helpers

**Files:**
- Create: `src/providers/anthropic/claude-direct.ts`
- Modify: `src/providers/anthropic/claude-cli.ts`
- Test: `src/__tests__/claude-direct.test.ts`

**Interfaces, `claude-direct.ts`:**
- `DIRECT_SETTINGS: string`, exactly `{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com","ANTHROPIC_AUTH_TOKEN":""}}`
- `withoutRouterEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv`, a copy without both variables, names matched case-insensitively
- `isRouterOnlyModel(model: string | undefined): boolean`, true for names containing `/` or starting with `gpt-`
- `type ClaudeLogin = { state: "ready" } | { state: "signed_out" } | { state: "other_credential"; source: string } | { state: "unknown" }`
- `readClaudeLogin(claude: ClaudeCommand, deps?: { execFile?; env? }): Promise<ClaudeLogin>`

**Interface, `claude-cli.ts`:**
- `runClaudeInTerminal(claude: ClaudeCommand, args: string[], env: NodeJS.ProcessEnv, deps?: ClaudeCliDeps): Promise<number>`

**Measured `claude auth status` output (2.1.355):** exit 1 with `loggedIn: false` when signed out. `authMethod` is `oauth_token`, `api_key` (plus `apiKeySource`), `api_key_helper` or `third_party` (plus `apiProvider`) for other credentials. Any other method with `loggedIn: true` counts as ready.

- [x] **Step 1:** Failing tests: override string, both variables removed in any case and the input untouched, router-only models, every row of the login table, unreadable output gives `unknown`, `auth status` runs with the override and the cleaned environment.
- [x] **Step 2:** Failing tests for `runClaudeInTerminal`: inherited terminal, exit code passed on, a signal maps to 130, one SIGINT listener while the child runs and none afterwards.
- [x] **Step 3:** Run `npx vitest run src/__tests__/claude-direct.test.ts`, expect FAIL.
- [x] **Step 4:** Implement, run again, expect PASS.

### Task 2: The `rc` command

**Files:**
- Create: `src/cli/cmd-rc.ts`
- Modify: `src/cli/index.ts`
- Test: `src/__tests__/cmd-rc.test.ts`

**Interfaces:**
- Consumes: everything from Task 1, `readClaudeProxySettings()`
- Produces: `registerRc(program: Command, deps?: RcDeps): void` and `buildRcArgs(input: { name?: string; continue?: boolean; resume?: string | boolean; model?: string; passthrough: string[] }): string[]`

**Decisions:**
- Usage: `cc-router rc [name] [-c | -r [id]] [claude arguments]`. Unknown options go to Claude Code. The first argument is the name unless it starts with `-`.
- Order: `--settings <override>`, `--continue` or `--resume [id]`, `--model default` (fallback only), `--remote-control [name]`, the rest. This keeps optional values from swallowing the next argument.
- `--continue` together with `--resume` is a `CliUsageError`.
- Signed out in a terminal: ask, run `auth login --claudeai` with the override, check again. Without a terminal: `CliUsageError` with the command to run.

- [x] **Step 1:** Failing tests for argument building, name detection, `--model` without `--`, refused `--settings` in both spellings, both fallback sources, explicit model wins.
- [x] **Step 2:** Failing tests for each login state, a declined sign-in, a sign-in that did not help, no terminal, the exit code, and that nothing writes the settings file.
- [x] **Step 3:** Run `npx vitest run src/__tests__/cmd-rc.test.ts`, expect FAIL.
- [x] **Step 4:** Implement, register in `index.ts` with two help examples, run again, expect PASS.

### Task 3: Separate router sign-ins

**Files:**
- Modify: `src/providers/anthropic/claude-cli.ts`, `src/utils/token-extractor.ts`, `src/cli/account-flows.ts`
- Test: `src/__tests__/claude-cli.test.ts`, `src/__tests__/account-flows.test.ts`

**Interfaces:**
- `extractFromCredentialsFileDetailed(configDir?: string)`, default `~/.claude`
- `ClaudeCliDeps.extract?: (configDir?: string) => Promise<CredentialExtractionResult>`
- `ClaudeCliDeps.loginRoot?: string`, default `CONFIG_DIR`
- `claudeLoginIsShared(platform?: NodeJS.Platform): boolean`, true on macOS

**Decisions:**
- Directory name: `claude-login-` plus random characters, created with `mkdtemp` in `~/.cc-router`.
- Leftovers older than one hour are removed at the next sign-in, so a sign-in in another terminal is left alone.
- A failed cleanup never discards the tokens. The credentials file is then deleted on its own.

- [x] **Step 1:** Failing tests: `CLAUDE_CONFIG_DIR` points below the root, directory gone after success, failure and a spawn error, tokens come from that directory, old leftovers removed and fresh ones kept, macOS unchanged, router variables not passed on.
- [x] **Step 2:** Failing tests for the messages: login unchanged, shared on macOS, import warning.
- [x] **Step 3:** Implement, run both files, expect PASS.

### Task 4: Documentation

**Files:** create `docs/remote-control.md`; modify `README.md`, `docs/README.md`, `docs/cli-reference.md`, `docs/oauth-tokens.md`, `docs/troubleshooting.md`, `CHANGELOG.md`, and the spec where the plan differs.

- [x] **Step 1:** Write the page: why it is off, how to use it, switching a conversation, limits, security, troubleshooting.
- [x] **Step 2:** Update the existing pages and the changelog.

### Task 5: Verification

- [x] **Step 1:** `npx tsc --noEmit`, the full test suite and a build.
- [x] **Step 2:** Run the built command against the real Claude Code without a login.
- [ ] **Step 3:** By hand with a real login and a phone, as listed in the spec.
