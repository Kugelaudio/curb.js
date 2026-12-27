import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  NoProjectsError,
  SMOKE_BUILDS,
  builtFrozen,
  checkProjects,
  classifyExamples,
  collect,
  concurrencyFrom,
  curbEnv,
  exitCode,
  needsBuild,
} from './check-projects.mjs'

const SCRIPT = fileURLToPath(new URL('./check-projects.mjs', import.meta.url))

function examplesTree(t, layout) {
  const root = mkdtempSync(path.join(tmpdir(), 'curb-examples-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [name, { agent = false, packageJson } = {}] of Object.entries(layout)) {
    mkdirSync(path.join(root, name, agent ? 'src/agent' : ''), { recursive: true })
    if (packageJson) writeFileSync(path.join(root, name, 'package.json'), JSON.stringify(packageJson))
  }
  return root
}

test('a directory with src/agent/ is a project, a curb package without one is broken, the rest is skipped', (t) => {
  const root = examplesTree(t, {
    'b-agent': { agent: true, packageJson: { scripts: { check: 'curb check' } } },
    'a-agent': { agent: true },
    slides: { packageJson: { scripts: { build: 'vite build' }, dependencies: { vite: '^7' } } },
    renamed: { packageJson: { scripts: { dev: 'curb dev' } } },
    'depends-only': { packageJson: { dependencies: { curb: 'file:../..' } } },
    'no-manifest': {},
  })
  writeFileSync(path.join(root, 'README.md'), 'not an example')

  const { projects, skipped, broken } = classifyExamples(root)

  assert.deepEqual(projects.map((p) => p.name), ['a-agent', 'b-agent'])
  assert.equal(projects[0].dir, path.join(root, 'a-agent'))
  assert.deepEqual(broken.map((b) => b.name), ['depends-only', 'renamed'])
  assert.deepEqual(skipped.map((s) => s.name), ['no-manifest', 'slides'])
})

test('a script that merely contains the letters curb does not make a project', (t) => {
  const root = examplesTree(t, { tool: { packageJson: { scripts: { lint: 'curbstone --fix' } } } })
  assert.deepEqual(classifyExamples(root).broken, [])
})

test('the real directories each hold a project, so CI checks something', () => {
  for (const dir of ['../examples', '../compat/projects']) {
    assert.ok(classifyExamples(fileURLToPath(new URL(dir, import.meta.url))).projects.length > 0)
  }
})

test('a project is built only when its agent imports what no bundle holds already', (t) => {
  const names = ['plain', 'typed', 'orchestrated', 'indirect', 'unreadable', 'insurance-agent']
  const root = examplesTree(t, Object.fromEntries(names.map((name) => [name, { agent: true }])))
  const write = (file, text) => writeFileSync(path.join(root, file), text)
  // Declared but not imported by the agent, and imported only by what `curb build` leaves out.
  write('plain/package.json', JSON.stringify({ dependencies: { curb: '*', zod: '1' } }))
  write('plain/src/agent/agent.tsx', 'import { Agent } from "curb"\nimport { openai } from "curb/providers"\nexport const App = () => <Agent llm={openai()} />')
  write('plain/src/agent/a.scenario.ts', 'import { scenario } from "curb/testing"\nscenario()')
  write('typed/src/agent/agent.ts', 'import type { VoicePipeline } from "curb/orchestration"\nexport const p: VoicePipeline = {}')
  write('orchestrated/src/agent/agent.ts', 'import { startCall } from "curb/orchestration"\nstartCall()')
  write('indirect/src/agent/agent.ts', 'export * from "../own"')
  write('indirect/src/own.ts', 'export const load = () => import("zod")')
  write('unreadable/src/agent/agent.ts', 'import {')
  write('insurance-agent/src/agent/agent.ts', 'import "zod"')
  assert.deepEqual(classifyExamples(root).projects.filter(needsBuild).map((p) => p.name), ['indirect', 'orchestrated', 'unreadable'])
})

test('every frozen project is checked and the oldest is built, next to the examples', () => {
  const [examples, frozen] = ['../examples', '../compat/projects'].map((dir) => fileURLToPath(new URL(dir, import.meta.url)))
  const { projects } = collect({ examples, frozen })
  const names = (list) => list.map((p) => p.name)
  assert.deepEqual(names(projects), [...names(classifyExamples(examples).projects), ...names(classifyExamples(frozen).projects)])
  assert.deepEqual(names(projects.filter((p) => p.build)), [...names(classifyExamples(examples).projects.filter(needsBuild)), '1.4.33'])
  assert.equal(builtFrozen([{ name: '1.14.1' }, { name: '1.4.33' }, { name: '1.14.1-insurance' }]), '1.4.33')
})

// What lets one build answer for all of them: their bundles hold the same framework modules.
test('a frozen project imports only what every bundle holds', () => {
  const root = fileURLToPath(new URL('../compat/projects', import.meta.url))
  for (const { name, dir } of classifyExamples(root).projects) assert.equal(needsBuild({ name, dir }), false, name)
})

test('a directory without a project fails instead of passing unchecked, and so does a name used twice', (t) => {
  const one = examplesTree(t, { same: { agent: true } })
  const two = examplesTree(t, { same: { agent: true } })
  assert.throws(() => collect({ examples: one, frozen: examplesTree(t, {}) }), NoProjectsError)
  assert.throws(() => collect({ examples: one, frozen: two }), /two projects are named same/)
})

/** The examples a smoke script runs `curb build` on: the directory each command with "build" as its
 * argument runs in. A script that only checks, starts or calls an example builds nothing. Throws on a
 * build whose verification is off or whose directory it cannot read. */
function builtBy(script) {
  const dirs = new Map([...script.matchAll(/const (\w+) = join\(root, "examples\/([\w-]+)"\)/g)].map(([, name, example]) => [name, example]))
  return [...script.matchAll(/\[([^[\]]*"build"[^[\]]*)\],\s*\{([^}]*)\}/g)].map(([, args, options]) => {
    assert.doesNotMatch(args, /--no-/, 'a smoke build keeps its verification')
    const example = dirs.get(/\bcwd: (\w+)/.exec(options)?.[1])
    assert.ok(example, `cannot tell what this builds: ${args}`)
    return example
  })
}

test('a smoke script builds an example only when it runs curb build in it', () => {
  const project = 'const sip = join(root, "examples/self-host-sip");\n'
  assert.deepEqual(builtBy(`${project}await run([curbBin, "start"], { cwd: sip });`), [])
  assert.deepEqual(builtBy(`${project}await run(node, [curbBin, "build", "--out", out], { cwd: sip, env });`), ['self-host-sip'])
  assert.throws(() => builtBy(`${project}await run([curbBin, "build", "--no-verify"], { cwd: sip });`), /verification/)
  assert.throws(() => builtBy(`${project}await run([curbBin, "build"], { cwd: other });`), /cannot tell/)
})

// check:examples runs beside the smoke suite and leaves these builds to it. A smoke script that drops
// one would leave the example built nowhere, and one that adds one would build it twice at once.
test('the examples a smoke script builds are the ones left to it', () => {
  const smoke = ['self-host-smoke', 'reference-examples-smoke'].flatMap((name) => builtBy(readFileSync(new URL(`./${name}.mjs`, import.meta.url), 'utf8')))
  assert.deepEqual(smoke, SMOKE_BUILDS)
})

test('every project gets check then build, and a failure does not stop the rest', async () => {
  const calls = []
  const results = await checkProjects(
    [{ name: 'one' }, { name: 'two' }],
    async (project, command) => {
      calls.push(`${project.name}:${command}`)
      return project.name === 'one' && command === 'check' ? { ok: false, detail: 'exited 1' } : { ok: true, detail: '' }
    },
    () => {},
  )

  assert.deepEqual(calls, ['one:check', 'one:build', 'two:check', 'two:build'])
  assert.deepEqual(
    results.filter((r) => !r.ok).map((r) => [r.name, r.command, r.detail]),
    [['one', 'check', 'exited 1']],
  )
})

test('a failing example run beside passing ones still turns the run red, and every failure is named', async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let inFlight = 0
  let maxInFlight = 0
  const blocks = []
  const results = await checkProjects(
    [{ name: 'pass-a' }, { name: 'bad-check' }, { name: 'pass-b' }, { name: 'bad-build' }],
    async (project, command) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      // The failures finish last and first, so neither the slowest nor the fastest
      // example decides the verdict by accident.
      await sleep(project.name === 'bad-check' ? 40 : 10)
      inFlight -= 1
      const fails = `${project.name}:${command}` === 'bad-check:check' || `${project.name}:${command}` === 'bad-build:build'
      return fails
        ? { ok: false, detail: 'exited 1', output: `${project.name} ${command} said no\n` }
        : { ok: true, detail: '', output: `${project.name} ${command} fine\n` }
    },
    (block) => blocks.push(block),
    3,
  )

  assert.ok(maxInFlight > 1, `ran one at a time (max in flight ${maxInFlight})`)
  assert.ok(maxInFlight <= 3, `exceeded the pool (max in flight ${maxInFlight})`)
  assert.equal(exitCode(results, []), 1)
  assert.deepEqual(
    results.map((r) => `${r.name}:${r.command}:${r.ok ? 'ok' : 'FAIL'}`),
    [
      'pass-a:check:ok', 'pass-a:build:ok',
      'bad-check:check:FAIL', 'bad-check:build:ok',
      'pass-b:check:ok', 'pass-b:build:ok',
      'bad-build:check:ok', 'bad-build:build:FAIL',
    ],
  )
  // One block per example, holding that example's output and nobody else's.
  assert.equal(blocks.length, 4)
  for (const block of blocks) {
    const name = block.match(/== (\S+): curb check/)[1]
    assert.ok(!block.replaceAll(name, '').match(/pass-a|pass-b|bad-check|bad-build/), block)
  }
  assert.match(blocks.find((b) => b.includes('== bad-check:')), /bad-check check said no\n {2}FAIL {2}bad-check {2}curb check/)
})

test('a command that throws is a failure of that example, not of the run', async () => {
  const results = await checkProjects(
    [{ name: 'one' }, { name: 'two' }],
    async (project) => {
      if (project.name === 'one') throw new Error('rm failed')
      return { ok: true, detail: '' }
    },
    () => {},
    2,
  )
  assert.deepEqual(results.filter((r) => !r.ok).map((r) => [r.name, r.detail]), [
    ['one', 'threw: rm failed'],
    ['one', 'threw: rm failed'],
  ])
  assert.equal(exitCode(results, []), 1)
  assert.equal(exitCode(results.filter((r) => r.ok), []), 0)
  assert.equal(exitCode([], [{ name: 'renamed' }]), 1)
})

test('concurrency is 4 by default and CURB_EXAMPLES_CONCURRENCY overrides it with a positive integer only', () => {
  assert.equal(concurrencyFrom({}), 4)
  assert.equal(concurrencyFrom({ CURB_EXAMPLES_CONCURRENCY: '' }), 4)
  assert.equal(concurrencyFrom({ CURB_EXAMPLES_CONCURRENCY: '2' }), 2)
  for (const bad of ['0', '-1', '1.5', 'two', ' 2']) {
    assert.throws(() => concurrencyFrom({ CURB_EXAMPLES_CONCURRENCY: bad }), /positive integer/)
  }
})

test('no project at all is a failure, not a green run over nothing', async () => {
  await assert.rejects(checkProjects([], async () => ({ ok: true, detail: '' }), () => {}), NoProjectsError)
})

// Runs the real CLI, so it needs `npm ci` at the Curb root first (the framework
// unit does that before this test). hollow is built for what its agent imports. The commands fail in well
// under a second on an agent that is not there, before any bundling.
test('broken examples checked side by side turn the whole run red and are all named in the summary', (t) => {
  const root = examplesTree(t, {
    empty: { agent: true },
    hollow: { agent: true },
    renamed: { packageJson: { scripts: { check: 'curb check' } } },
  })
  writeFileSync(path.join(root, 'hollow/src/agent/other.ts'), 'import "zod"')

  const run = spawnSync(process.execPath, [SCRIPT, root], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, CURB_EXAMPLES_CONCURRENCY: '2' },
  })

  assert.equal(run.status, 1, run.stdout + run.stderr)
  assert.match(run.stdout, /2 project\(s\), 2 at a time: empty, hollow/)
  assert.match(run.stdout, /curb examples: FAIL, 3 command\(s\) over 2 project\(s\)/)
  for (const name of ['empty', 'hollow']) {
    assert.match(run.stdout, new RegExp(`FAIL {2}${name} {2}curb check: exited 1`))
  }
  assert.match(run.stdout, /FAIL {2}hollow {2}curb build: exited 1/)
  assert.match(run.stdout, /FAIL {2}renamed: package\.json runs or depends on curb/)
})

test('the build environment drops LiveKit and Curb settings and keeps the rest', () => {
  assert.deepEqual(
    curbEnv({ PATH: '/bin', LIVEKIT_API_KEY: 'k', CURB_PROFILE: 'p', HOME: '/h' }),
    { PATH: '/bin', HOME: '/h' },
  )
})
