import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'

const CLI = new URL('../cli.ts', import.meta.url).pathname
let root: string

before(() => {
  root = mkdtempSync(join(tmpdir(), 'mte-models-'))
})
after(() => rmSync(root, { recursive: true, force: true }))

function home(name: string, models?: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, '.mte'), { recursive: true })
  if (models !== undefined) {
    writeFileSync(join(dir, '.mte', 'models.json'), models)
  }
  return dir
}

function run(homeDir: string) {
  return spawnSync(process.execPath, [CLI, 'models'], { encoding: 'utf8', env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir } })
}

describe('mte models', () => {
  it('prints one MTE_MODEL row per valid id and skips bad ids and agent keys', () => {
    const res = run(home('ok', JSON.stringify({ claude: ['a/b', 'bad id', 3], antigravity: ['x'], 'Bad Key': ['y'] })))
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('MTE_MODEL claude a/b\nMTE_MODEL antigravity x\n')
  })

  it('prints nothing and exits 0 for a missing or invalid file', () => {
    for (const dir of [home('missing'), home('invalid', '{nope')]) {
      const res = run(dir)
      expect(res.status).toBe(0)
      expect(res.stdout).toBe('')
    }
  })
})
