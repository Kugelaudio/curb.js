#!/usr/bin/env node
// Every Curb project under a directory passes `curb check`, and the ones whose bundle differs
// pass `curb build`, so a change that breaks one fails CI instead of surprising the next person
// who opens it.
//
//   npm run check:examples    examples/, and compat/projects/, projects frozen from older releases
//   npm run check:compat      compat/projects/ alone
//   node scripts/check-projects.mjs [<dir>] [--frozen <dir>]
//
// Both directories go through one process, which type-checks every project after the first in a
// fraction of the time.
//
// The test points it at a fixture tree to prove a broken project turns the run red.
//
// Runs after `npm ci` at the Curb root. Projects are found by listing the directory,
// never from a list kept here, so a new one is covered with no edit to this file:
//
//   - a directory with src/agent/ is a Curb project (the marker bin/curb.js and
//     resolveAgentDir use) and is checked, and built when needsBuild says so;
//   - a directory with no src/agent/ that names curb in its package.json fails: it is
//     a broken project, and skipping it would drop it from CI without a red check;
//   - anything else (examples/overview is a Vite slide page) is printed as skipped.
//
// The CLI is wired the way scripts/self-host-smoke.mjs wires it:
// the in-repo framework's bin/curb.js (TypeScript source through tsx, no dist), run
// from the project directory, LIVEKIT_* and CURB_* removed from the environment, and
// the artifact written to a temporary directory that is removed after each build.
// `curb build` keeps its verification on: it starts the artifact and renders every
// skill, which is what catches a bundle that compiles and then does nothing.
//
// `curb check` type-checks a project, loads its agent and renders every skill. `curb build` bundles
// the framework with the agent, and from one checkout every project resolves the same installed
// packages, so two agents that import the same packages get the same artifact but for their own
// sources. A project is therefore built only when its agent imports something no bundle holds already
// (needsBuild), and not when a smoke script builds it (SMOKE_BUILDS). What a project declares in
// package.json does not count: a provider plugin is bundled for every agent here.
// Of the frozen projects only the oldest is built (builtFrozen); each is checked.
//
// Every example gets its commands even after a failure, so one CI run names every
// broken example. Exit code is 1 when any command failed, any project is broken, or
// no project was found at all.
//
// Examples run CURB_EXAMPLES_CONCURRENCY at a time (default 4; a build is ~45 s on a CI
// runner). One example's check and build stay in order, and its CLI output is buffered
// and printed as one block when the example finishes, so parallel output never
// interleaves. Running them side by side shares no writable state: a check writes nothing, each build has its
// own --out under the work dir, `curb build` writes generated files inside its own
// project and verifies in a fresh mkdtemp, and the one fixed port (the LiveKit worker's
// health port 8081) binds only after the "starting worker" marker verify stops at.

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { format, parseArgs } from 'node:util'

import { buildSync } from 'esbuild'

const CURB_ROOT = path.resolve(import.meta.dirname, '..')
const CURB_CLI = path.join(CURB_ROOT, 'packages/framework/bin/curb.js')
const SELF = fileURLToPath(import.meta.url)
const TSX_IMPORT = createRequire(import.meta.url).resolve('tsx')

// The smoke test's build budget; a build takes ~7 s on an M-series Mac.
const CHECK_TIMEOUT_MS = 120_000
const BUILD_TIMEOUT_MS = 240_000

const DEFAULT_CONCURRENCY = 4

// A package.json script that runs the curb CLI (`curb dev`, `curb check`, ...).
const RUNS_CURB = /(^|[\s;&|])curb(\s|$)/

/** The examples a smoke script runs `curb build` on, verification on (scripts/self-host-smoke.mjs). A second
 * build beside it would write the same .curb/build, so none is made here. */
export const SMOKE_BUILDS = ['insurance-agent']

// What every bundle holds, whatever the agent says.
const ALWAYS_BUNDLED = /^(curb|curb\/providers|react|react\/jsx(-dev)?-runtime)$/
const SOURCE = /\.[cm]?[jt]sx?$/
const NOT_BUNDLED = /\.(d|test|scenario)\.[cm]?[jt]sx?$/

/** The packages a project's agent imports at run time, through its own files too. A type import is
 * gone by then. Sources esbuild cannot read count as one, so that `curb build` says what is wrong. */
export function agentImports(dir) {
  const agent = path.join(dir, 'src', 'agent')
  const entryPoints = readdirSync(agent, { recursive: true })
    .filter((file) => SOURCE.test(file) && !NOT_BUNDLED.test(file))
    .map((file) => path.join(agent, file))
  if (entryPoints.length === 0) return []
  try {
    const { metafile } = buildSync({
      entryPoints,
      absWorkingDir: dir,
      outdir: 'unwritten',
      write: false,
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      jsx: 'automatic',
      metafile: true,
      logLevel: 'silent',
    })
    const imports = Object.values(metafile.inputs).flatMap((input) => input.imports)
    return [...new Set(imports.filter((i) => i.external).map((i) => i.path))].sort()
  } catch {
    return ['(unreadable)']
  }
}

/** Whether a project's bundle holds something no other build here covers (see the header). */
export function needsBuild({ name, dir }) {
  return !SMOKE_BUILDS.includes(name) && agentImports(dir).some((imported) => !ALWAYS_BUNDLED.test(imported))
}

const byVersion = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })

/** The one frozen project that is built: the oldest, whose shape is furthest from today's. A frozen
 * project's agent imports only what every bundle holds, so the others bundle what this one does. */
export function builtFrozen(projects) {
  return [...projects].sort(byVersion)[0]?.name
}

export class NoProjectsError extends Error {}

function namesCurb(packageJsonPath) {
  if (!existsSync(packageJsonPath)) return false
  const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  const scripts = Object.values(manifest.scripts ?? {})
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies }
  return scripts.some((script) => RUNS_CURB.test(script)) || 'curb' in dependencies
}

/**
 * Sorts every directory under `examplesDir` into the three cases in the header.
 * Plain files are ignored: an example is a directory.
 */
export function classifyExamples(examplesDir) {
  const projects = []
  const skipped = []
  const broken = []
  for (const name of readdirSync(examplesDir).sort()) {
    const dir = path.join(examplesDir, name)
    if (!statSync(dir).isDirectory()) continue
    if (existsSync(path.join(dir, 'src', 'agent'))) {
      projects.push({ name, dir })
    } else if (namesCurb(path.join(dir, 'package.json'))) {
      broken.push({ name, reason: 'package.json runs or depends on curb, but there is no src/agent/' })
    } else {
      skipped.push({ name, reason: 'no src/agent/ and no curb in package.json, so not a Curb project' })
    }
  }
  return { projects, skipped, broken }
}

/** The environment the smoke test builds with: the caller's, minus every LiveKit and Curb setting. */
export function curbEnv(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('LIVEKIT_') && !name.startsWith('CURB_')),
  )
}

/** How many examples run at once: CURB_EXAMPLES_CONCURRENCY, a positive integer, else 4. */
export function concurrencyFrom(env) {
  const raw = env.CURB_EXAMPLES_CONCURRENCY
  if (raw === undefined || raw === '') return DEFAULT_CONCURRENCY
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`CURB_EXAMPLES_CONCURRENCY must be a positive integer, got ${JSON.stringify(raw)}`)
  }
  return Number(raw)
}

/**
 * Runs check, then build unless `project.build` is false, for every project through `runCommand(project, command)`,
 * which resolves `{ ok, detail, output? }`, `concurrency` projects at a time. Each
 * project's commands and output go to `log` as one block when that project finishes.
 * Returns one result per command, in project order whatever order they finished in.
 */
export async function checkProjects(projects, runCommand, log = console.log, concurrency = 1) {
  if (projects.length === 0) {
    throw new NoProjectsError('no Curb project found, so nothing was checked')
  }
  const perProject = new Array(projects.length)
  let next = 0
  const lane = async () => {
    while (next < projects.length) {
      const index = next++
      const project = projects[index]
      const lines = []
      const results = []
      for (const command of project.build === false ? ['check'] : ['check', 'build']) {
        lines.push(`\n== ${project.name}: curb ${command}`)
        const began = performance.now()
        let outcome
        try {
          outcome = await runCommand(project, command)
        } catch (error) {
          outcome = { ok: false, detail: `threw: ${error.message}` }
        }
        const { ok, detail, output = '', seconds: reportedSeconds } = outcome
        const seconds = reportedSeconds ?? (performance.now() - began) / 1000
        if (output) lines.push(output.replace(/\n$/, ''))
        results.push({ name: project.name, command, ok, detail, seconds })
        lines.push(`  ${ok ? 'ok  ' : 'FAIL'}  ${project.name}  curb ${command}  (${seconds.toFixed(1)}s)${ok ? '' : `: ${detail}`}`)
      }
      perProject[index] = results
      log(lines.join('\n'))
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, projects.length) }, lane))
  return perProject.flat()
}

/** 0 when every command passed and no project is broken, else 1. */
export function exitCode(results, broken) {
  return results.every((result) => result.ok) && broken.length === 0 ? 0 : 1
}

/** Runs the CLI to completion, stdout and stderr buffered together into `output`; never rejects. */
function runCli(args, cwd, env, timeoutMs, children) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CURB_CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(child)
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      children.delete(child)
      resolve({ ok: false, detail: `could not start node: ${error.message}`, output })
    })
    // "close", not "exit": it fires after both pipes drained, so no output is lost.
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      children.delete(child)
      if (timedOut) resolve({ ok: false, detail: `timed out after ${timeoutMs / 1000}s`, output })
      else if (code === 0) resolve({ ok: true, detail: '', output })
      else resolve({ ok: false, detail: `exited ${code ?? signal}`, output })
    })
  })
}

/**
 * Batch worker invoked via `node --import tsx scripts/check-projects.mjs --check-worker`:
 * runs `checkProject` across every project in one process so TypeScript's immutable AST cache
 * (`cachedCompilerHost` in typecheck.ts) parses lib/node_modules/framework files once instead of
 * once per project.
 */
async function runCheckWorker() {
  const { checkProject, printCheckReport } = await import('../packages/framework/src/cli/check.ts')
  const { reloadPublicMarkdownCache } = await import('../packages/framework/src/public-context.ts')
  process.on('message', async (message) => {
    if (!message || message.type === 'close') {
      process.exit(0)
      return
    }
    const { id, dir } = message
    const began = performance.now()
    const lines = []
    const origLog = console.log
    const origWarn = console.warn
    const origError = console.error
    const capture = (...args) => lines.push(format(...args))
    console.log = capture
    console.warn = capture
    console.error = capture
    try {
      process.chdir(dir)
      process.env.AGENT_PROJECT_DIR = dir
      await reloadPublicMarkdownCache(dir)
      const report = await checkProject(dir, { env: process.env })
      const code = printCheckReport(report)
      const seconds = (performance.now() - began) / 1000
      const output = lines.join('\n')
      process.send?.({
        id,
        ok: code === 0,
        detail: code === 0 ? '' : `exited ${code}`,
        output,
        seconds,
      })
    } catch (error) {
      const seconds = (performance.now() - began) / 1000
      const msg = error instanceof Error ? error.stack || error.message : String(error)
      lines.push(msg)
      process.send?.({
        id,
        ok: false,
        detail: 'exited 1',
        output: lines.join('\n'),
        seconds,
      })
    } finally {
      console.log = origLog
      console.warn = origWarn
      console.error = origError
    }
  })
}

/** Runs `curb check` for all projects sequentially in one tsx worker sharing TypeScript's AST cache. */
function startBatchChecks(projects, env, children, workDir) {
  const results = new Map()
  const resolvers = new Map()
  for (const project of projects) {
    results.set(
      project.dir,
      new Promise((resolve) => {
        resolvers.set(project.dir, resolve)
      }),
    )
  }
  const toPosix = (p) => p.split('\\').join('/')
  const tsxConfigPath = path.join(workDir, 'tsx.tsconfig.json')
  const include = [
    toPosix(path.join(path.relative(workDir, path.join(CURB_ROOT, 'packages/framework/src')), '**/*')),
    ...projects.map((p) => toPosix(path.join(path.relative(workDir, path.join(p.dir, 'src')), '**/*'))),
  ]
  writeFileSync(tsxConfigPath, `${JSON.stringify({ compilerOptions: { jsx: 'react-jsx' }, include }, null, 2)}\n`)
  const worker = spawn(process.execPath, ['--import', TSX_IMPORT, SELF, '--check-worker'], {
    cwd: CURB_ROOT,
    env: { ...env, TSX_TSCONFIG_PATH: tsxConfigPath },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  children.add(worker)
  let workerStderr = ''
  worker.stderr.on('data', (chunk) => (workerStderr += chunk))
  let nextIndex = 0
  let currentTimer = null
  const clearCurrentTimer = () => {
    if (currentTimer) {
      clearTimeout(currentTimer)
      currentTimer = null
    }
  }
  const sendNext = () => {
    clearCurrentTimer()
    if (nextIndex >= projects.length) {
      if (worker.connected) worker.send({ type: 'close' })
      return
    }
    const project = projects[nextIndex++]
    currentTimer = setTimeout(() => {
      worker.kill('SIGKILL')
      resolvers.get(project.dir)?.({ ok: false, detail: `timed out after ${CHECK_TIMEOUT_MS / 1000}s`, output: workerStderr })
      resolvers.delete(project.dir)
    }, CHECK_TIMEOUT_MS)
    worker.send({ id: project.dir, dir: project.dir })
  }
  worker.on('message', (reply) => {
    clearCurrentTimer()
    const resolve = resolvers.get(reply.id)
    if (resolve) {
      resolvers.delete(reply.id)
      resolve({ ok: reply.ok, detail: reply.detail, output: reply.output, seconds: reply.seconds })
    }
    sendNext()
  })
  worker.on('close', (code, signal) => {
    clearCurrentTimer()
    children.delete(worker)
    for (const [dir, resolve] of resolvers) {
      resolve({ ok: false, detail: `exited ${code ?? signal ?? 1}`, output: workerStderr })
      resolvers.delete(dir)
    }
  })
  worker.on('error', (error) => {
    clearCurrentTimer()
    children.delete(worker)
    for (const [dir, resolve] of resolvers) {
      resolve({ ok: false, detail: `could not start node: ${error.message}`, output: workerStderr })
      resolvers.delete(dir)
    }
  })
  if (projects.length > 0) sendNext()
  return results
}

/** Every project of both directories, each with whether it is built. A name in both is an error: it
 * names the project in the report and its build's folder. */
export function collect({ examples, frozen }) {
  const all = { projects: [], skipped: [], broken: [] }
  for (const [dir, builds] of [
    [examples, () => needsBuild],
    [frozen, (projects) => ({ name }) => name === builtFrozen(projects)],
  ]) {
    if (!dir) continue
    const found = classifyExamples(dir)
    if (found.projects.length + found.broken.length === 0) throw new NoProjectsError(`no Curb project found under ${path.relative(CURB_ROOT, dir)}, so nothing was checked`)
    const isBuilt = builds(found.projects)
    all.projects.push(...found.projects.map((project) => ({ ...project, build: isBuilt(project) })))
    all.skipped.push(...found.skipped)
    all.broken.push(...found.broken)
  }
  const names = all.projects.map(({ name }) => name)
  const twice = names.find((name, index) => names.indexOf(name) !== index)
  if (twice) throw new Error(`two projects are named ${twice}`)
  return all
}

async function main(dirs) {
  const startedAt = performance.now()
  let collected
  try {
    collected = collect(dirs)
  } catch (error) {
    if (!(error instanceof NoProjectsError)) throw error
    console.error(`curb examples: FAIL\n  ${error.message}`)
    return 1
  }
  const { projects, skipped, broken } = collected
  const toBuild = projects.filter((project) => project.build)
  const concurrency = concurrencyFrom(process.env)
  console.log(
    `curb examples: ${projects.length} project(s), ${concurrency} at a time: ${projects.map((p) => p.name).join(', ')}`,
  )
  console.log(`  build ${toBuild.map((p) => p.name).join(', ') || 'none'}`)
  for (const { name, reason } of skipped) console.log(`  skip  ${name}: ${reason}`)
  for (const { name, reason } of broken) console.log(`  FAIL  ${name}: ${reason}`)

  const env = curbEnv(process.env)
  const workDir = mkdtempSync(path.join(tmpdir(), 'curb-examples-'))
  const children = new Set()
  // Synchronous, so it also runs on the "exit" event an uncaught error reaches: a
  // runaway build is killed and no ~175 MB artifact is left behind.
  const release = () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(workDir, { recursive: true, force: true })
  }
  process.on('exit', release)

  // Start checking all projects in one shared-AST tsx worker right away, and overlap with the
  // bounded `curb build` pool so checks finish behind the builds instead of stalling build lanes.
  const batchChecks = startBatchChecks(projects, env, children, workDir)
  const batchBuilds = new Map()
  const buildResolvers = new Map()
  for (const project of toBuild) {
    batchBuilds.set(
      project.dir,
      new Promise((resolve) => {
        buildResolvers.set(project.dir, resolve)
      }),
    )
  }
  let nextBuild = 0
  const buildLane = async () => {
    while (nextBuild < toBuild.length) {
      const project = toBuild[nextBuild++]
      const outDir = path.join(workDir, project.name)
      const began = performance.now()
      let outcome
      try {
        outcome = await runCli(['build', '--out', outDir], project.dir, env, BUILD_TIMEOUT_MS, children)
      } catch (error) {
        outcome = { ok: false, detail: `threw: ${error.message}` }
      } finally {
        rmSync(outDir, { recursive: true, force: true })
      }
      const seconds = (performance.now() - began) / 1000
      buildResolvers.get(project.dir)?.({ ...outcome, seconds })
    }
  }
  const buildLanes = Promise.all(Array.from({ length: Math.min(concurrency, toBuild.length) }, buildLane))

  const runCommand = async (project, command) => {
    if (command === 'check') return batchChecks.get(project.dir)
    return batchBuilds.get(project.dir)
  }

  let results
  try {
    results = await checkProjects(projects, runCommand, console.log, concurrency)
    await buildLanes
  } catch (error) {
    if (!(error instanceof NoProjectsError)) throw error
    console.error(`\ncurb examples: FAIL\n  ${error.message}`)
    return 1
  } finally {
    release()
  }

  const code = exitCode(results, broken)
  const total = ((performance.now() - startedAt) / 1000).toFixed(1)
  const verdict = code === 0 ? 'PASS' : 'FAIL'
  console.log(`\ncurb examples: ${verdict}, ${results.length} command(s) over ${projects.length} project(s) in ${total}s`)
  for (const { name, command, ok, seconds, detail } of results) {
    console.log(`  ${seconds.toFixed(1).padStart(6)}s  ${ok ? 'ok  ' : 'FAIL'}  ${name}  curb ${command}${ok ? '' : `: ${detail}`}`)
  }
  for (const { name, reason } of broken) console.log(`          FAIL  ${name}: ${reason}`)
  return code
}

if (path.resolve(process.argv[1] ?? '') === SELF) {
  if (process.argv[2] === '--check-worker') {
    await runCheckWorker()
  } else {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { frozen: { type: 'string' } } })
    if (positionals.length > 1 || (!positionals[0] && !values.frozen)) throw new Error('usage: check-projects.mjs [<dir>] [--frozen <dir>]')
    process.exit(await main({ examples: positionals[0] && path.resolve(positionals[0]), frozen: values.frozen && path.resolve(values.frozen) }))
  }
}
