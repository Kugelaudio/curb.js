# Installation

Create an agent and talk to it. You need Node.js 22.12 or newer and a KugelAudio account.

## Create a project

```bash
mkdir insurance-agent && cd insurance-agent
npm create curb.js .
```

The installer asks nothing. By default the whole agent runs on KugelAudio with one sign-in, and
flags after `--` pick other providers.

Create the project in the folder itself rather than in a subfolder: a coding agent started there
then loads the project's `.mcp.json`, `CLAUDE.md` and `AGENTS.md`.

The project depends on `"curb": "npm:curb.js@<version>"`: Curb is `curb.js` on npm, and your code
imports it as `curb`. `npm create curb` is the same installer under a shorter name.

To try the newest preview instead of the stable version:

```bash
npm create curb.js@preview .
```

## Start from a business template

The project starts as Juno, a demo assistant. `--template` starts it closer to what you build:

```bash
npm create curb.js my-agent -- --template support
```

| Template | Starts as |
| --- | --- |
| `default` | Juno, a personal assistant that shows how Curb works |
| `support` | Mara, customer support: order lookup, returns and shipping policies, tickets |
| `booking` | Lena, appointment booking: free slots, booking and cancelling, a price list |
| `nova` | Nova, the phone of a laser tag arena: free times, bookings, a birthday cake |
| `milo` | Milo, a smart home by voice: lights, blinds, film, wake-up (pretend devices) |
| `lane` | Lane, a ride-along in the car: food on the route, route change, messages (pretend devices) |

The sample company, orders and calendar are made up: replace them with your own. An unknown name
fails and lists the templates.

An existing project moves to a preview with `npx curb upgrade --preview` ([Upgrading](./upgrading.md)).

## Sign in

```bash
npx curb login
```

This opens your browser once. There is no key to copy, and every Curb command in the project then
uses your login. For CI or a server, set `KUGELAUDIO_API_KEY` in `.env`; it wins over the login.

## Talk to it

```bash
npm run dev
```

The preview opens on `http://127.0.0.1:4000` with Juno, the demo agent of a new project. Type to it,
or press **Start call** and talk. Beside the conversation, the Context panel shows what the model
has right now ([The preview](./preview.md)).

## Next steps

- [Project structure](./project-structure.md): what the installer created.
- [Agents and skills](./agents-and-skills.md): replace Juno with your own agent.
