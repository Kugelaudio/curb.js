# `curb login`

Signs in to KugelAudio in the browser. The login is stored in `~/.config/curb/`, and a project then runs
on it with no key in `.env`. A `KUGELAUDIO_API_KEY` you set wins.

```bash
npx curb login [--url <web>] [--no-open] [--device]
```

## Options

| Option | What it does |
|---|---|
| `--url <web>` | Another app URL |
| `--no-open` | Only prints the sign-in URL, to open in a browser on the same machine |
| `--device` | Signs in with a code, from a browser on any machine |

## Two ways to sign in

**In the browser on this machine** (the default on a Mac, Windows or a Linux desktop). The CLI opens
`/cli/login`, and the browser hands the sign-in back to the CLI on `127.0.0.1`. Nothing to copy.

**With a code** (`--device`). The CLI prints a link and a code such as `ABCD-EFGH`:

```text
To sign in, open this link in any browser and approve the code ABCD-EFGH:
  https://www.kugelaudio.com/cli/device?code=ABCD-EFGH
Or go to https://www.kugelaudio.com/cli/device and enter ABCD-EFGH.
```

Open the link in any browser, on any machine, check that the page shows the same code, and approve.
The CLI notices on its own and finishes; nothing comes back to paste. It waits as long as the code
is valid (about 10 minutes).

`curb login` signs in with a code on its own where the browser cannot reach this machine's
`127.0.0.1`: an SSH session (`SSH_CONNECTION`, `SSH_TTY`), a GitHub Codespace, a cloud shell, a remote
Claude Code session (`CLAUDE_CODE_REMOTE`), a container (`/.dockerenv`), a VM named `vm` (a coding
agent's cloud environment), or Linux with no `DISPLAY` or `WAYLAND_DISPLAY`. A web app that does not
offer sign-in with a code yet gets the browser sign-in there instead; with `--device` it is an error.

Never paste a `127.0.0.1` link back from the browser: on a machine other than the browser's, use the
code.

## A sign-in the CLI was stopped in

The code and what proves it is yours are saved in `~/.config/curb/pending-login.json` (mode 0600)
before the CLI starts waiting. If `curb login` is stopped before you approve, as a coding agent's
sandbox may do when its turn ends, approve anyway: the next `npx curb login` picks up the same code,
and `curb deploy`, `curb secrets push`, `curb check`, `curb voices`, `curb dev` and `curb say` finish
the sign-in first, with the project's key and link. Until it is approved, they say where to approve
it. The file is removed once the sign-in ends.

## When the web cannot be reached

| Message | Cause and fix |
|---|---|
| `This machine cannot reach <web> (HTTP 403 from the network, not from KugelAudio)` | A sandbox's network proxy blocks the web app. Allow its host in the environment's network settings (a coding agent's cloud environment: its allowed domains), or connect the KugelAudio MCP connector (`<web>/mcp`) in your chat app and deploy with its tools |
| `This machine cannot reach <web> (...)` | No network to the web app from here; same fixes |
| `<web> does not offer sign-in with a code yet (HTTP 404)` | An older or self-hosted web app. Run `npx curb login` on a computer with a browser, or set `KUGELAUDIO_API_KEY` in `.env` |

## How it ends

The browser ends on a page of the web app that says whether the sign-in worked: `/cli/login/result`.
The CLI holds the browser's answer until the login is stored, so a login it could not store shows
as failed in the browser too. With `--url`, a web app that does not have that page shows its own "not
found" there. The login itself still completes, and the terminal says how it ended.

A link that does not belong to the running `curb login`, or that comes back without a code, gets a
small page from the CLI itself, on `127.0.0.1`.

## Version history

| Version | Changes |
|---|---|
| v1.40.0 | `--device` signs in with a code; chosen on its own over SSH, in a container or a cloud VM. A stopped sign-in is finished by the next command. Windows opens the whole sign-in URL |
| v1.19.0 | `--no-open` no longer says it is opening a browser |
| v1.18.0 | The browser ends on a page of the web app |
| v1.11.9 | Replaces the key in `.env` for a KugelAudio project |
| v1.3.4 | `curb login` introduced |
