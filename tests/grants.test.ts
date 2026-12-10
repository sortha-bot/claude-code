import { describe, expect, test } from 'bun:test'
import { Grants, scopeOf } from '../src/grants'

const cwd = '/work/proj'
const bash = (command: string) => scopeOf('Bash', { command }, cwd)

describe('scopeOf Bash', () => {
  test('chained, substituted, redirected or env-prefixed commands have no scope', () => {
    for (const c of [
      'git status && rm -rf x', 'git status; rm x', 'git log | sh', 'git $(rm x)', 'git `x`', 'git a > f', 'git a < f', 'git status\nrm x', 'git status\rrm x',
      'ls &', 'git ${IFS}x', 'git (x)', 'FOO=1 git status', '  FOO=1 git status',
      'sudo git status', 'env git status', 'sh -c "git status"', 'bash x.sh', '/bin/sh x', 'xargs rm', 'eval x', 'python x.py', 'curl http://x', 'find . -delete', 'sed -i s/a/b/ f', '',
    ]) expect(bash(c)).toBeNull()
  })

  test('subcommand tools are scoped to the subcommand, others to the program', () => {
    expect(bash('git status')).toEqual({ key: 'bash:git status', label: 'git status' })
    expect(bash('git   status  -s')).toEqual({ key: 'bash:git status', label: 'git status' })
    expect(bash('npm run build')).toEqual({ key: 'bash:npm run', label: 'npm run' })
    expect(bash('ls -la')).toEqual({ key: 'bash:ls', label: 'ls' })
    expect(bash('git')).toEqual({ key: 'bash:git', label: 'git' })
  })

  test('options before the subcommand (git -c ...) have no scope', () => {
    expect(bash('git -c core.pager=x log')).toBeNull()
    expect(bash('docker --host x ps')).toBeNull()
  })

  test('label hides nothing: control characters are made visible and the label is cut at 64', () => {
    expect(bash('ls‮')?.label).toContain('\\u{202E}')
    expect(bash('a'.repeat(200))!.label).toHaveLength(64)
  })
})

describe('scopeOf other tools', () => {
  test('file edits: inside the folder yes, outside or without a path no', () => {
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      expect(scopeOf(tool, { file_path: '/work/proj/src/a.ts' }, cwd)).toEqual({ key: 'edit', label: 'file edits in this folder' })
      expect(scopeOf(tool, { file_path: 'src/a.ts' }, cwd)?.key).toBe('edit')
      expect(scopeOf(tool, { file_path: '/work/other/a.ts' }, cwd)).toBeNull()
      expect(scopeOf(tool, { file_path: '/work/proj/../other/a.ts' }, cwd)).toBeNull()
      expect(scopeOf(tool, { file_path: '/work/projx/a.ts' }, cwd)).toBeNull()
      expect(scopeOf(tool, {}, cwd)).toBeNull()
    }
    expect(scopeOf('NotebookEdit', { notebook_path: '/work/proj/n.ipynb' }, cwd)?.key).toBe('edit')
    expect(scopeOf('NotebookEdit', { notebook_path: '/etc/n.ipynb' }, cwd)).toBeNull()
  })

  test('WebFetch by host; bad URLs and other schemes have no scope', () => {
    expect(scopeOf('WebFetch', { url: 'https://docs.x.dev/a?b=1' }, cwd)).toEqual({ key: 'fetch:docs.x.dev', label: 'docs.x.dev' })
    expect(scopeOf('WebFetch', { url: 'not a url' }, cwd)).toBeNull()
    expect(scopeOf('WebFetch', { url: 'file:///etc/passwd' }, cwd)).toBeNull()
  })

  test('any other tool is scoped to its name', () => {
    expect(scopeOf('Grep', {}, cwd)).toEqual({ key: 'tool:Grep', label: 'Grep' })
  })
})

describe('Grants', () => {
  test('are per thread', () => {
    const g = new Grants()
    g.add('a', 'k')
    expect(g.has('a', 'k')).toBe(true)
    expect(g.has('b', 'k')).toBe(false)
    expect(g.has('a', 'other')).toBe(false)
  })
})
