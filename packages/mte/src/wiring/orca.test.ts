import { afterEach, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import { orcaJson, runOrca } from './orca.ts'

describe('orcaJson', () => {
  it('returns the parsed result object', () => {
    expect(orcaJson({ status: 0, stdout: '{"result":{"a":1}}', stderr: '' })).toEqual({ a: 1 })
  })

  it('returns null on non-zero status', () => {
    expect(orcaJson({ status: 1, stdout: '{"result":{"a":1}}', stderr: '' })).toBe(null)
  })

  it('returns null on malformed stdout', () => {
    expect(orcaJson({ status: 0, stdout: 'not json', stderr: '' })).toBe(null)
  })

  it('returns null when result is not an object', () => {
    expect(orcaJson({ status: 0, stdout: '{"result":3}', stderr: '' })).toBe(null)
  })
})

describe('runOrca', () => {
  const saved = process.env.ORCA_CLI_COMMAND
  afterEach(() => {
    if (saved === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = saved
  })

  it('surfaces a spawn error as status 127 with the message in stderr', () => {
    process.env.ORCA_CLI_COMMAND = '/nonexistent/orca-binary'
    const res = runOrca(['status'], process.cwd())
    expect(res.status).toBe(127)
    expect(res.stderr).toContain('ENOENT')
  })
})
