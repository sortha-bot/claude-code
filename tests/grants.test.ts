import { describe, expect, test } from 'bun:test'
import { Grants, scopeOf } from '../src/grants'

const cwd = '/work/proj'
const bash = (command: string) => scopeOf('Bash', { command }, cwd)

describe('scopeOf Bash', () => {
  test('chained, substituted, redirected, env-prefixed or quoted-program commands have no scope', () => {
    for (const c of [
      'git status && rm -rf x', 'git status; rm x', 'git log | sh', 'git $(rm x)', 'git `x`', 'git a > f', 'git a < f', 'git status\nrm x', 'git status\rrm x',
      'ls &', 'git ${IFS}x', 'git (x)', 'FOO=1 git status', '  FOO=1 git status', "'sh' -c x", '/bin/sh -c x', '"git" status', '\\rm x', '',
    ]) expect(bash(c)).toBeNull()
  })

  test('read-only programs and subcommands get a broad scope', () => {
    expect(bash('git status')).toEqual({ key: 'bash:git status', label: 'git status' })
    expect(bash('git   status  -s')).toEqual({ key: 'bash:git status', label: 'git status' })
    expect(bash('git log --oneline -20')?.key).toBe('bash:git log')
    expect(bash('npm test')?.key).toBe('bash:npm test')
    expect(bash('ls -la src')).toEqual({ key: 'bash:ls', label: 'ls' })
    expect(bash('cat README.md')?.key).toBe('bash:cat')
  })

  test('read-only programs reading outside the project get only the exact command', () => {
    for (const c of ['cat ~/.ssh/id_rsa', 'cat /etc/passwd', 'cat ../other/.env', 'head "a b"']) expect(bash(c)?.key).toBe(`bash-exact:${c}`)
  })

  test('everything else is granted only as the exact command', () => {
    expect(bash('find . -delete')).toEqual({ key: 'bash-exact:find . -delete', label: 'find . -delete' })
    expect(bash('find . -exec rm {} +')?.key).not.toBe(bash('find . -delete')?.key)
    expect(bash('npm run build')?.key).toBe('bash-exact:npm run build')
    expect(bash("awk '{print}' f")?.key).toBe("bash-exact:awk '{print}' f")
    expect(bash('git -c core.pager=x log')?.key).toBe('bash-exact:git -c core.pager=x log')
    expect(bash('git diff --output=/tmp/x')?.key).toBe('bash-exact:git diff --output=/tmp/x')
    expect(bash('git log -c')?.key).toBe('bash-exact:git log -c')
    expect(bash('sudo git status')?.key).toBe('bash-exact:sudo git status')
    expect(bash('git  push   origin')?.key).toBe('bash-exact:git push origin')
  })

  test('options outside the allowlists only get the exact command', () => {
    for (const c of [
      'git grep -Ox foo', 'git grep --open-files-in-pager=sh foo', 'git branch -D main', 'git branch', 'git diff --no-index /etc/passwd x',
      'git log --format=%H', 'git show --textconv HEAD', 'git log --output=x', 'tree -o .claude/x', 'grep --include=x y', 'ls --color=always',
      'bun test --preload ./x.ts', 'npm test -- --watch',
    ]) expect(bash(c)?.key).toBe(`bash-exact:${c}`)
    expect(bash('git log -n 5 --oneline origin/main..HEAD')?.key).toBe('bash:git log')
    expect(bash('git diff --cached -- src/a.ts')?.key).toBe('bash:git diff')
    expect(bash('grep -rn foo src')?.key).toBe('bash:grep')
    expect(bash('bun test tests/a.test.ts')?.key).toBe('bash:bun test')
  })

  test('long commands have no scope; labels make control characters visible', () => {
    expect(bash('docker run ' + 'a'.repeat(60))).toBeNull()
    expect(bash('ls‮')).toBeNull()
    expect(bash('touch a‮b')?.label).toContain('\\u{202E}')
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
