# Workflow rules

For anything under `.github/workflows/`:

- **Prefer `pull_request` over `pull_request_target`.** `pull_request_target` runs with this
  repository's secrets and a write token on behalf of a fork, so it must never check out or run
  the pull request's code.
- **Set minimal `permissions` per job.** Keep the workflow default at `contents: read`, and grant
  anything more on the one job that needs it.
- **Pin third-party actions to a commit SHA,** with the version in a trailing comment:
  `uses: actions/checkout@<sha> # v6.1.0`. A tag can be moved; a SHA cannot.
- **Run every job on a GitHub-hosted runner,** named as a plain label such as `ubuntu-24.04`. A fork's
  pull request then runs the same jobs on a fresh machine. Never skip a job for a fork: gate passes a
  skipped job. `scripts/workflow-safety.test.mjs` enforces this.
- **Set `persist-credentials: false` on every checkout.** Only a step that runs `git push` needs the
  token left behind; the tag and release jobs call the API and do not check out. The Windows jobs fetch
  the commit with `git` and no token, because the action spends about 8 s there on credentials.
- **Steps that write the same files never overlap.** `test.yml` starts its Linux checks with
  `background: true` and holds one back with `wait: <id>` only where two share files. `wait-all:` comes
  before anything reads `steps.<id>.outcome`. At most ten steps run at once, and
  `scripts/ci-key.test.mjs` fails on an overlap that is not allowed.
- **Make a slow check faster, never spread it over machines.** `publish.yml` and `compat-nightly.yml`
  run one job per platform, with every check side by side. A check that outgrows its job needs less
  work: fewer builds of the same thing, no real waiting. `scripts/publish-workflow.test.mjs` fails on
  a sharded job.
- **Run `setup-node` before a `parallel:` group, never inside one.** The runner writes the event file
  for each action it starts, and `setup-node` fails when it reads a half-written one.
  `scripts/workflow-safety.test.mjs` enforces this.
- **Add `concurrency` where runs supersede each other,** and cancel only what a newer run replaces.
  A push to `main` and a release must always finish.
