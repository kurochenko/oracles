// A mutant's 10 s limit (L15) clocks its copies' tests, not the loading of
// their modules (plan.mjs `copyClock`, oracle-gaps.plan.copy-clock). The plan
// oracle owns the rule; this test is the wiring: the setup file's began row,
// the batch watchdog that reads it, and the report. A copy is a new test
// file, so each copy loads its modules again, and with many contexts a cold
// context's load waits on the other contexts' transforms in the CLI's one
// process. Here the oracle file's import takes 10.5 s by itself, past the
// limit, and its first test kills the mutant in milliseconds: the mutant is
// killed, not cut `out of time` after 0 of its reaching tests.
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'
import { realPathOf as cliPathOf } from '../oracle-gaps/paths.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), `..`)
const cli = join(root, `oracle-gaps`, `index.mjs`)
const LOAD_MS = 10_500

const scratch: Array<string> = []
afterAll(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// The environment a CLI run gets, with no state from this Vitest worker.
const cleanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith(`VITEST`) &&
        !name.startsWith(`ORACLE_`) &&
        name !== `TEST` &&
        name !== `NODE_ENV`,
    ),
  ) as Record<string, string>

// A package whose oracle file imports a module that takes LOAD_MS to load.
// It resolves Vitest, fast-check and a copy of this package's build, as
// tests/oracle-gaps-cold-store.test.ts's fixture does.
function slowLoadingPackage(): string {
  const pkg = cliPathOf(mkdtempSync(join(tmpdir(), `gap-clock-pkg-`)))
  scratch.push(pkg)
  mkdirSync(join(pkg, `src`))
  mkdirSync(join(pkg, `tests`))
  mkdirSync(join(pkg, `node_modules`, `@tanstack`), { recursive: true })
  writeFileSync(
    join(pkg, `package.json`),
    `{"name":"clock-fixture","private":true,"type":"module"}\n`,
  )
  writeFileSync(
    join(pkg, `src`, `double.ts`),
    `export function double(n: number): number {\n  return n + n\n}\n`,
  )
  writeFileSync(
    join(pkg, `tests`, `slow-load.ts`),
    `await new Promise((resolve) => setTimeout(resolve, ${LOAD_MS}))\nexport const loaded = true\n`,
  )
  writeFileSync(
    join(pkg, `tests`, `double.oracle.test.ts`),
    [
      `import fc from 'fast-check'`,
      `import { differs, oracleProperty, pass } from '@tanstack/oracles'`,
      `import { double } from '../src/double'`,
      `import { loaded } from './slow-load'`,
      `oracleProperty({`,
      `  id: 'fixture.double',`,
      `  owns: ['src/double.ts#double'],`,
      `  law: { statement: 'double(n) is n plus n', authority: 'a test fixture', limits: 'integers only' },`,
      `  histories: { arbitrary: fc.integer({ min: -20, max: 20 }), runs: 5, fixedSeeds: [1], states: [], measured: [] },`,
      `  model: (n: number) => n + n,`,
      `  driver: (n: number, observe: (c: string, v: unknown) => void) => { observe('value', loaded ? double(n) : 0) },`,
      `  check: (_n: number, trace: any, expected: number) => {`,
      `    const seen = trace.find(({ checkpoint }: { checkpoint: string }) => checkpoint === 'value')?.value`,
      `    return differs('value', 'double is n plus n', seen, expected) ?? pass`,
      `  },`,
      `})`,
      ``,
    ].join(`\n`),
  )
  for (const name of [`vitest`, `fast-check`])
    symlinkSync(
      join(root, `node_modules`, name),
      join(pkg, `node_modules`, name),
      `dir`,
    )
  // A copy of the build, so a build that tests/package.test.ts runs at the
  // same time cannot empty it under the run.
  const build = realpathSync(mkdtempSync(join(tmpdir(), `gap-clock-oracles-`)))
  scratch.push(build)
  writeFileSync(
    join(build, `package.json`),
    readFileSync(join(root, `package.json`)),
  )
  symlinkSync(join(root, `node_modules`), join(build, `node_modules`), `dir`)
  cpSync(join(root, `dist`), join(build, `dist`), { recursive: true })
  symlinkSync(build, join(pkg, `node_modules`, `@tanstack`, `oracles`), `dir`)
  return pkg
}

describe(
  `a mutant's limit clocks its copies' tests`,
  { timeout: 180_000 },
  () => {
    test(`a copy whose modules load past the limit is judged by its tests`, () => {
      const pkg = slowLoadingPackage()
      const out = join(pkg, `out`)
      const run = spawnSync(
        process.execPath,
        [
          cli,
          `--package`,
          pkg,
          `--source`,
          `src/double.ts`,
          `--contexts`,
          `1`,
          `--no-store`,
          `--out`,
          out,
        ],
        { encoding: `utf8`, timeout: 170_000, cwd: root, env: cleanEnv() },
      )
      const story = `${run.stderr}`.slice(-4000)
      expect(run.status, story).toBe(0)
      const report = JSON.parse(readFileSync(join(out, `results.json`), `utf8`))
      const outcomes = report.results.map(
        (mutant: { outcome: string; detail?: string }) =>
          [mutant.outcome, mutant.detail].filter(Boolean).join(`: `),
      )
      expect(outcomes.length, story).toBeGreaterThan(0)
      expect(outcomes, story).toEqual(outcomes.map(() => `killed`))
    })
  },
)
