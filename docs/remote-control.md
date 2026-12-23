# Remote Control (`/rc`)

[Remote Control](https://code.claude.com/docs/en/remote-control) lets you steer
a Claude Code session on your computer from the Claude app or claude.ai/code.
Claude Code turns it off in every session that runs through CC-Router. For the
sessions you want on your phone, use:

```bash
cc-router rc
```

It starts one Claude Code session that talks to Anthropic directly, with Remote
Control on. All other sessions keep using the router.

## Why it is off by default

Remote Control needs your claude.ai login and a direct connection to
`api.anthropic.com`. CC-Router replaces both through `ANTHROPIC_AUTH_TOKEN` and
`ANTHROPIC_BASE_URL`. Claude Code checks for this on purpose, and CC-Router does
not try to hide from that check.

`cc-router rc` overrides the two values for its own process. It does not change
`~/.claude/settings.json`, so there is nothing to switch back afterwards.

## Using it

```bash
cc-router rc                    # new session
cc-router rc "Laptop"           # with a name you recognise on the phone
cc-router rc --continue         # continue the latest conversation in this folder
cc-router rc --resume           # pick a conversation
cc-router rc --model sonnet     # other options go to Claude Code
```

The first time, it offers to sign you in to claude.ai. **Use the same account as
in the Claude app on your phone**, otherwise the session does not show up there.
The account may also be one of your router accounts.

While a session is connected, `cc-router status` shows it under
[REMOTE CONTROL](dashboard.md#remote-control). Press `Tab` there for details,
such as whether the last message came from your phone or from this computer.

The proxy does not have to run, and the command works in
[client mode](client-mode.md) too.

## Moving a conversation

Both kinds of session share the same history:

1. Exit Claude Code.
2. In the same folder, run `cc-router rc --continue` for a remote session, or
   `claude --continue` to go back to the router.

A resumed conversation keeps its model. If it last used an OpenAI model, add
`--model opus`, because that model only exists in the router.

## Limits

- One account per session, without failover. When it hits its limit, continue
  through the router with `claude --continue`.
- If the account is also in the router, its usage still shows up in the
  dashboard with the next usage refresh.
- OpenAI models are not available. If your default model only exists in the
  router, the session starts with Claude Code's own default and says so.

## Security

- Remote Control only makes outbound HTTPS connections. No port is opened.
- The session's traffic does not pass through CC-Router, and `cc-router rc`
  reads whether you are signed in, never the tokens.
- Anyone who gets into your claude.ai account can steer the session. Turn on
  **Require trusted devices** in your claude.ai settings.
- Permission prompts stay on, and you can answer them from the phone. Do not
  combine Remote Control with skipped permission checks.

## Troubleshooting

**Claude Code is not signed in, although it was before.** On macOS, and for
accounts imported with `cc-router accounts add claude`, the router and Claude
Code share one login. The router's token refresh can invalidate Claude Code's
copy. Run `claude auth login` again, and do not import that login into the
router. See [OAuth tokens](oauth-tokens.md#signing-in-from-cc-router).

**Another credential is active.** `cc-router rc` names it, for example
`ANTHROPIC_API_KEY`. Remove it where it is set and try again.

**Remote Control still does not connect.** Run `/rc` in the session: Claude Code
names the reason. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and
`CLAUDE_CODE_DISABLE_FEATURE_FLAGS` turn Remote Control off, for example.
