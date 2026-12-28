// A context transforms an oracle file's modules before it runs a mutant's copy
// of the file. Transforms run on the CLI's one main thread, which every
// context shares, so a copy that waited for them would spend its mutant's 10 s
// (L15) on a wait that grows with `--contexts`, and be cut before its first
// test.
//
// The fixture's plugin names each context and records each module that it
// transforms, and its setup file records when a mutant's copy starts. Some
// mutants never settle, so their contexts are replaced, and a replacement must
// transform the modules first too, each by the id that the file imports it by
// (`?raw`). The second context transforms slowly, and the first, whose modules
// the unmutated runs transformed, must not judge beside it. The test reads the
// order of the events, never their time.
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, test } from 'vitest'
import { realPathOf } from '../oracle-gaps/paths.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), `..`)

test(
  `a context transforms an oracle file's modules before a mutant's copy starts`,
  { timeout: 60_000 },
  () => {
    const pkg = realPathOf(mkdtempSync(join(tmpdir(), `gap-load-`)))
    onTestFinished(() => rmSync(pkg, { recursive: true, force: true }))
    const events = join(pkg, `events.jsonl`)
    const files = {
      'package.json': `{"type":"module"}`,
      'vitest.config.mjs': `
import { appendFileSync } from 'node:fs'
export default () => {
  const context = globalThis.contexts = (globalThis.contexts ?? 0) + 1
  return {
    define: { CONTEXT: String(context) },
    test: { setupFiles: ['./setup.mjs'] },
    plugins: [{
      name: 'events',
      async transform(_code, id) {
        const name = /(source\\.mjs|note\\.txt.*)$/.exec(id)?.[0]
        if (name && context === 2) await new Promise((resolve) => setTimeout(resolve, 1000))
        if (name) appendFileSync(${JSON.stringify(events)}, JSON.stringify({ context, event: name }) + '\\n')
      },
    }],
  }
}`,
      'setup.mjs': `
import { appendFileSync } from 'node:fs'
import { inject } from 'vitest'
const run = inject('oracleGaps')
if (Object.values(run.units ?? { run }).some((unit) => unit.mutant !== null))
  appendFileSync(${JSON.stringify(events)}, JSON.stringify({ context: CONTEXT, event: 'copy' }) + '\\n')`,
      'note.txt': `A note.`,
      'source.mjs': `
export async function sum(a, b, c, d) {
  await new Promise((resolve) => { if (a > 0) resolve() })
  return a + b + c + d + a * b + b * c + c * d
}`,
      'sum.oracle.test.mjs': `
import { differs, oracleProperty, pass } from ${JSON.stringify(join(root, `src/index.ts`))}
import { sum } from './source.mjs'
import './note.txt?raw'
oracleProperty({
  id: 'fixture.sum',
  owns: ['source.mjs#sum'],
  law: { statement: 'The sum is 30.', authority: 'a test fixture', limits: 'one input' },
  histories: { enumerated: [[1, 2, 3, 4]], states: [] },
  model: () => 30,
  driver: async (h, observe) => observe('sum', await sum(...h)),
  check: (_h, trace, expected) => differs('sum', 'sum', trace[0]?.value, expected) ?? pass,
})`,
    }
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(pkg, name), text)
    mkdirSync(join(pkg, `node_modules`))
    for (const name of [`vitest`, `fast-check`])
      symlinkSync(
        join(root, `node_modules`, name),
        join(pkg, `node_modules`, name),
        `junction`,
      )
    const cli = join(root, `oracle-gaps`, `index.mjs`)
    const flags = [`--source`, `source.mjs`, `--contexts`, `2`, `--no-store`]
    const run = spawnSync(
      process.execPath,
      [cli, `--package`, pkg, ...flags, `--out`, join(pkg, `out`)],
      {
        encoding: `utf8`,
        timeout: 50_000,
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !/^(VITEST|ORACLE_|TEST$|NODE_ENV$)/.test(name),
          ),
        ),
      },
    )
    expect(run.status, run.stderr).toBe(0)
    // Each context's events, up to its first copy and after it.
    const before = new Map<number, Array<string>>()
    const after = new Map<number, Array<string>>()
    let contextsBeforeFirstCopy: Array<number> | undefined
    for (const line of readFileSync(events, `utf8`).trim().split(`\n`)) {
      const { context, event } = JSON.parse(line)
      if (!before.has(context)) before.set(context, [])
      if (event === `copy`) {
        contextsBeforeFirstCopy ??= [...before.keys()].sort()
        after.set(context, after.get(context) ?? [])
      } else (after.get(context) ?? before.get(context))?.push(event)
    }
    expect(contextsBeforeFirstCopy, run.stderr).toEqual([1, 2])
    // Both contexts judged mutants, and so did a replacement.
    expect(after.size, run.stderr).toBeGreaterThan(2)
    for (const [context, late] of after)
      expect(
        { early: before.get(context)?.sort(), late },
        `context ${context}`,
      ).toEqual({ early: [`note.txt?raw`, `source.mjs`], late: [] })
  },
)
