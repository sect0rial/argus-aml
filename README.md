# argus-aml

Add the [Argus API](https://daertho.com/founders/)'s compliance tools to your AI agent: sanctions and PEP screening,
adverse media, face checks, document reviews, safeguarding reconciliation, e-signatures and financial-crime typologies,
as MCP tools.

```bash
npx argus-aml init
```

You need Node.js 18 or newer (`node -v` to check; get it at https://nodejs.org). It starts you on a sandbox key. Sandbox results are invented, cost nothing, and need no account.

## What this script does

Exactly this, and nothing else:

1. **One request** to `POST https://argus.unbackoffice.com/v1/founder/sandbox-key` to create a sandbox key.
   No account, no email, no personal data. Skipped when you give it a key or one is already saved.
   With `--login` instead (see [Going live](#going-live)): `POST /v1/founder/device`, your browser opens the sign-in
   page, and `POST /v1/founder/device/poll` every few seconds until you have signed in.
2. **Writes one file**, `~/.config/argus/key`, with mode 600 so only you can read it.
3. **Adds the Argus server** to the agents it finds on this machine, and only those:

   | Agent      | How it's detected          | What is touched                                     |
   | ---------- | -------------------------- | --------------------------------------------------- |
   | Claude Code | `claude` CLI on your PATH | `claude mcp add --scope user argus …`               |
   | Cursor     | `~/.cursor/` exists        | `argus` entry in `~/.cursor/mcp.json`               |
   | Codex      | `~/.codex/` exists         | `[mcp_servers.argus]` in `~/.codex/config.toml`     |
   | Windsurf   | `~/.codeium/windsurf/`     | `argus` entry in `~/.codeium/windsurf/mcp_config.json` |
   | Gemini CLI | `~/.gemini/` exists        | `argus` entry in `~/.gemini/settings.json`          |
   | Claude desktop app | its config folder exists | `argus` entry in `claude_desktop_config.json`, which runs `~/.config/argus/bridge.js` |

   The Claude desktop app runs MCP servers as local programs, so for it the script copies
   [`bin/bridge.js`](bin/bridge.js) (about 120 lines, no dependencies) to `~/.config/argus/bridge.js`. The bridge reads
   the key from `~/.config/argus/key` when the app starts it and passes messages between the app and the Argus server.
   The key is not written into the app's config.

   Only the `argus` entry is written; the rest of each file is left as it was. A config file that isn't valid JSON is
   left alone and reported.

It sends nothing else anywhere and collects no telemetry. The whole script is [`bin/init.js`](bin/init.js), about
450 lines with no dependencies. To see what it would do on your machine before it does it:

```bash
npx argus-aml init --print
```

## Going live

Sign in and get your live key in one step:

```bash
npx argus-aml init --login
```

It prints a code and opens `argus.unbackoffice.com/founders/device` in your browser. Check the page shows the same
code, then sign in with Google, GitHub or Microsoft. Your live key comes back to the script, which saves it and sets up
your agents as above. The key is never printed, never shown in the browser and never emailed. One key per person: if
you already have one, signing in this way replaces it (same allowance, same end date) and the old one stops working.

The script waits about 100 seconds. If you haven't finished signing in by then it stops and says so; run the same
command again and it carries on with the same sign-in (it keeps that in `~/.config/argus/login.json`, readable only by
you, until the sign-in ends). `ARGUS_LOGIN_WAIT_SECONDS` changes the wait, and `ARGUS_NO_BROWSER=1` prints the link
without opening it. An AI agent can run this for you: paste the setup prompt from daertho.com into it.

If Daertho gave you a key another way, run:

```bash
npx argus-aml init --key-stdin
```

It asks for the key and doesn't show what you type, so the key stays out of your shell history. You can also pipe
it in (`pbpaste | npx argus-aml init --key-stdin` on a Mac) or have `ARGUS_API_KEY` set in the environment, for
example by your secrets manager. `--key ak_your_live_key` still works and prints a warning, because a key on the
command line is saved in your shell history.

The key is written to `~/.config/argus/key` and into the config files in the table above, each readable only by
you. For Claude Code the key is handed to the `claude` CLI as an argument, which other programs running on your
machine could read for the moment the command runs.

Same URL, same tools. The only change is that results stop carrying `"sandbox": true`. Running `init` again later
keeps the saved key: it never swaps a live key for a sandbox one.

## Any other MCP client

Point it at `https://argus.unbackoffice.com/mcp` and send your key in the `X-API-Key` header. A client that can only
start local programs can run `node ~/.config/argus/bridge.js` after `init`, as the Claude desktop app does.

## The sandbox

On a sandbox key, Sberbank and Wagner Group are screened against the real lists. The test names Sandbox Sanctioned,
Sandbox PEP and Sandbox Possible give invented matches. Any other name is not searched at all, so "no match" for a
real person on a sandbox key tells you nothing about them.

## Plain HTTP

```bash
curl https://argus.unbackoffice.com/v1/screen \
  -H "X-API-Key: $(cat ~/.config/argus/key)" \
  -H "Content-Type: application/json" \
  -d '{"name": "Sberbank"}'
```

API reference: https://argus.unbackoffice.com/developers/reference

## Licence

The installer in this package is MIT licensed. The Argus API it connects to is a Daertho service under its own terms.
