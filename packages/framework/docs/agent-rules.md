<!-- BEGIN:curb-rules `curb upgrade` rewrites this block; keep your own rules outside it. -->
**Keep Curb current.** When you start work on this project, and whenever a feature the docs
describe is missing or Curb itself misbehaves, run `npx curb upgrade --check`. When it finds a
newer release it prints what changed; run `npx curb upgrade` to install it. That also runs
`npx curb check` on the new version: fix every error it reports, then run `npx curb test`, and
read the guide in `node_modules/curb/docs/agent-guide/` again, since it ships with Curb.
`npx curb check` warns with `CURB_OUTDATED` when npm has a newer Curb than this project.
<!-- END:curb-rules -->
