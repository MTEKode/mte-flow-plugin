import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { openWorkspaceMemoryStore } from '../memory/memory-migration.ts'
import { expect } from '../test-support/expect.ts'
import { writePhase, writePin, writePlanner } from '../wiring/state.ts'

const CLI = new URL('../cli.ts', import.meta.url).pathname
const SKILL = new URL('../../assets/skill/SKILL.md', import.meta.url).pathname
let root: string

before(() => {
  root = mkdtempSync(join(tmpdir(), 'mte-status-'))
})
after(() => rmSync(root, { recursive: true, force: true }))

function repo(name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  spawnSync('git', ['init', '-q'], { cwd: dir })
  return dir
}

function run(cwd: string, args: string[], sessionId?: string, input?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ORCA_AGENT_SESSION_ID
  delete env.ORCA_TERMINAL_HANDLE
  if (sessionId !== undefined) {
    env.ORCA_AGENT_SESSION_ID = sessionId
  }
  return spawnSync(process.execPath, [CLI, 'status', ...args], { cwd, encoding: 'utf8', env, input })
}

describe('mte status', () => {
  it('exits 0 with JSON in a non-git directory', () => {
    const dir = join(root, 'plain')
    mkdirSync(dir)
    const res = run(dir, ['--json'])
    expect(res.status).toBe(0)
    expect(JSON.parse(res.stdout)).toEqual({
      planner: { claimed: false, isCaller: false },
      pins: { coder: null, qa: null },
      phase: null,
      runId: null
    })
  })

  it('reports claim, pins, phase and run id; plain output is the same JSON', () => {
    const ws = repo('full')
    writePlanner(ws, { sessionId: 'p' })
    writePin(ws, { agent: 'claude', model: 'm' })
    const phase = writePhase(ws, 4, 'build', { runId: 'run_1' })
    const res = run(ws, ['--json'], 'p')
    const out = JSON.parse(res.stdout)
    expect(out.planner).toEqual({ claimed: true, isCaller: true })
    expect(out.pins).toEqual({ coder: { agent: 'claude', model: 'm' }, qa: null })
    expect(out.phase).toEqual(phase)
    expect(out.runId).toBe('run_1')
    expect(run(ws, [], 'p').stdout).toBe(res.stdout)
    expect(JSON.parse(run(ws, ['--json'], 'other').stdout).planner).toEqual({ claimed: true, isCaller: false })
  })

  it('exits 0 and prints an error key on a corrupt pin file', () => {
    const ws = repo('corrupt')
    mkdirSync(join(ws, '.mte'), { recursive: true })
    writeFileSync(join(ws, '.mte', 'worker-pin.json'), '{nope')
    const res = run(ws, ['--json'])
    expect(res.status).toBe(0)
    expect(typeof JSON.parse(res.stdout).error).toBe('string')
  })

  it('the exact SKILL.md shell line prints the fallback JSON with an empty PATH', () => {
    const line = readFileSync(SKILL, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('Estado actual: !`'))
    expect(line === undefined).toBe(false)
    const command = line!.slice(line!.indexOf('!`') + 2, line!.lastIndexOf('`'))
    const res = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { PATH: '' } })
    expect(res.status).toBe(0)
    expect(JSON.parse(res.stdout).error).toContain('mte no está instalado')
  })

  it('SKILL.md carries the line right under the planner heading', () => {
    const lines = readFileSync(SKILL, 'utf8').split('\n')
    const at = lines.findIndex((l) => l.startsWith('## Si eres el planner'))
    expect(lines.slice(at + 1, at + 4).some((l) => l.startsWith('Estado actual: !`mte status --json'))).toBe(true)
  })
})

describe('mte status --claude-hook', () => {
  const payload = (ws: string) => JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', cwd: ws })

  it('prints nothing for a non-planner and never creates a memory DB', () => {
    const ws = repo('hook-bystander')
    writePlanner(ws, { sessionId: 'p' })
    writePhase(ws, 4, 'build', { runId: 'run_1' })
    const res = run(ws, ['--claude-hook'], 'other', payload(ws))
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
    expect(spawnSync('git', ['status', '--short', '--ignored'], { cwd: ws, encoding: 'utf8' }).stdout).not.toContain('.local')
  })

  it('prints nothing without a stored phase', () => {
    const ws = repo('hook-nophase')
    writePlanner(ws, { sessionId: 'p' })
    expect(run(ws, ['--claude-hook'], 'p', payload(ws)).stdout).toBe('')
  })

  it('prints the phase and the latest checkpoint for the planner', () => {
    const ws = repo('hook-planner')
    writePlanner(ws, { sessionId: 'p' })
    writePhase(ws, 4, 'build', { runId: 'run_1' })
    const store = openWorkspaceMemoryStore(ws)
    store.save_note('checkpoint', 'run_1', 'old checkpoint')
    store.save_note('checkpoint', 'run_1', 'T-3 done, next T-4')
    store.close()
    const res = run(ws, ['--claude-hook'], 'p', payload(ws))
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('MTE run run_1: fase 4 — build.')
    expect(res.stdout).toContain('T-3 done, next T-4')
    expect(res.stdout).not.toContain('old checkpoint')
  })

  it('prints only the phase line when there is no checkpoint', () => {
    const ws = repo('hook-nocheckpoint')
    writePlanner(ws, { sessionId: 'p' })
    writePhase(ws, 2, 'plan', { runId: 'run_2' })
    expect(run(ws, ['--claude-hook'], 'p', payload(ws)).stdout.trim()).toBe('MTE run run_2: fase 2 — plan.')
  })
})
