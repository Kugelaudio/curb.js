# `curb upgrade`

Updates the project's `curb` dependency to the latest version on npm ([Upgrading](../upgrading.md)).
It takes no version and refuses any other argument; to pin one, run
`npm install curb@npm:curb.js@<version>`.

When the new version needs a newer `react` or `react-dom` than the project's `package.json` allows,
it raises them to the version's peer range first and says so. If the install fails, `package.json` is
restored, React included.

After the install it:

- prints what changed: the release notes of every version between the one the project had and the
  new one, newest first,
- updates the block of Curb rules in the project's `AGENTS.md`, between the `curb-rules` markers, and
  touches nothing else in the file. A file without the block gets it at the end; a project without
  an `AGENTS.md` gets none,
- runs `npx curb check` with the new version. When the check fails, the new version stays installed and
  the command exits 1: fix what the check reports, then run it again.

It does not run `npx curb test`, which can call a model; run it once the check passes.

```bash
npx curb upgrade [--check] [--preview]
```

## Options

| Option | What it does |
|---|---|
| `--check` | Only reports: the newest version and what changed up to it |
| `--preview` | Takes the newest preview |

## Example

```bash
npx curb upgrade --check
```

## Version history

| Version | Changes |
|---|---|
| v1.41.0 | Prints what changed, updates the Curb rules in `AGENTS.md`, and runs `curb check` after the install |
| v1.23.0 | Raises `react` and `react-dom` to what the new version needs |
| v1.16.0-preview.1 | Reads npm only |
| v1.15.0 | `--preview` added |
| v0.1.2 | `curb upgrade` introduced |
