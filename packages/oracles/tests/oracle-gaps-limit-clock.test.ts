// A mutant's 10 s limit (L15) clocks its copies' tests, not the loading of
// their modules (plan.mjs `copyClock`, oracle-gaps.plan.copy-clock). The plan
// oracle owns the rule; these tests are the wiring: the setup file's began
// row, the batch watchdog that reads it, the evidence store, and the report.
import { spawn } from 'node:child_process'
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

// An oracle file of the fixture: the module it loads takes `loadMs`, and its
// hooks wait `aroundMs` around the file and `beforeMs` before its tests. A
// file that is not `strict` owns the code and accepts any value.
interface Owner {
  loadMs?: number
  aroundMs?: number
  beforeMs?: number
  strict: boolean
}
const wait = (ms: number) =>
  `await new Promise((resolve) => setTimeout(resolve, ${ms}))`
const ownerFile = (name: string, owner: Owner) =>
  [
    `import { aroundAll, beforeAll } from 'vitest'`,
    `import fc from 'fast-check'`,
    `import { differs, oracleProperty, pass } from '@tanstack/oracles'`,
    `import { double } from '../src/double'`,
    owner.loadMs ? `import './${name}-load'` : ``,
    owner.aroundMs
      ? `aroundAll(async (runSuite) => { ${wait(owner.aroundMs)}; await runSuite() }, 60_000)`
      : ``,
    owner.beforeMs
      ? `beforeAll(async () => { ${wait(owner.beforeMs)} }, 60_000)`
      : ``,
    `oracleProperty({`,
    `  id: 'fixture.${name}',`,
    `  owns: ['src/double.ts#double'],`,
    `  law: { statement: 'double(n) is n plus n', authority: 'a test fixture', limits: 'integers only' },`,
    `  histories: { arbitrary: fc.integer({ min: -20, max: 20 }), runs: 5, fixedSeeds: [1], states: [], measured: [] },`,
    `  model: (n: number) => n + n,`,
    `  driver: (n: number, observe: (c: string, v: unknown) => void) => { observe('value', double(n)) },`,
    `  check: (_n: number, trace: any, expected: number) => {`,
    `    const seen = trace.find(({ checkpoint }: { checkpoint: string }) => checkpoint === 'value')?.value`,
    owner.strict
      ? `    return differs('value', 'double is n plus n', seen, expected) ?? pass`
      : `    return pass`,
    `  },`,
    `})`,
    ``,
  ].join(`\n`)

// A package with those oracle files. It resolves Vitest, fast-check and a
// copy of this package's build, as tests/oracle-gaps-cold-store.test.ts's
// fixture does.
function packageOf(owners: Record<string, Owner>): string {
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
  for (const [name, owner] of Object.entries(owners)) {
    writeFileSync(
      join(pkg, `tests`, `${name}.oracle.test.ts`),
      ownerFile(name, owner),
    )
    if (owner.loadMs)
      writeFileSync(
        join(pkg, `tests`, `${name}-load.ts`),
        `${wait(owner.loadMs)}\nexport {}\n`,
      )
  }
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

// One run of the CLI over the package: each mutant's outcome, how many copies
// it reused, and the run's last lines.
async function check(pkg: string, ...flags: Array<string>) {
  const out = join(pkg, `out`)
  const child = spawn(
    process.execPath,
    [
      cli,
      `--package`,
      pkg,
      `--source`,
      `src/double.ts`,
      `--contexts`,
      `1`,
      `--seed`,
      `1`,
      `--out`,
      out,
      ...flags,
    ],
    {
      timeout: 170_000,
      cwd: root,
      env: { ...cleanEnv(), XDG_CACHE_HOME: join(pkg, `cache`) },
    },
  )
  let story = ``
  child.stderr.on(`data`, (chunk) => (story += chunk))
  child.stdout.resume()
  const status = await new Promise((resolve) => child.on(`close`, resolve))
  story = story.slice(-4000)
  expect(status, story).toBe(0)
  const report = JSON.parse(readFileSync(join(out, `results.json`), `utf8`))
  const outcomes: Array<string> = report.results.map(
    (mutant: { outcome: string; detail?: string }) =>
      [mutant.outcome, mutant.detail].filter(Boolean).join(`: `),
  )
  return { outcomes, story, report }
}

describe.concurrent(
  `a mutant's limit clocks its copies' tests`,
  { timeout: 180_000 },
  () => {
    test(`a copy whose modules load past the limit is judged by its tests`, async () => {
      const pkg = packageOf({ double: { loadMs: 10_500, strict: true } })
      const { outcomes, story } = await check(pkg, `--no-store`)
      expect(outcomes, story).toEqual([`killed`])
    })

    test(`a copy whose tests begin and run past the limit is cut`, async () => {
      const pkg = packageOf({ double: { beforeMs: 10_500, strict: true } })
      const { outcomes, story } = await check(pkg, `--no-store`)
      expect(outcomes, story).toEqual([`timeout: out of time`])
    })

    // The first owner's 7 s and the second's 4 s add up to more than 10 s, but
    // the 7 s come before the first owner's tests begin. A stored copy that
    // spent them would leave the second owner too little time to kill.
    test(`a check that reuses stored copies judges as the check that ran them`, async () => {
      const pkg = packageOf({
        accepts: { aroundMs: 7000, strict: false },
        judges: { beforeMs: 4000, strict: true },
      })
      const cold = await check(pkg)
      expect(cold.outcomes, cold.story).toEqual([`killed`])
      const warm = await check(pkg)
      expect(warm.outcomes, warm.story).toEqual(cold.outcomes)
      expect(
        warm.report.evidence?.reused ?? warm.report.reused,
        JSON.stringify(Object.keys(warm.report)),
      ).toBeGreaterThan(0)
    })
  },
)
