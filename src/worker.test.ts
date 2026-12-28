// Runs the worker against Orca's stand-in host, with fake `gh` and `open` commands on PATH.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import type { MockHost, TestWorker } from 'orca/testing'
import * as main from './worker'

type Reply = { stdout?: string; stderr?: string; delay?: number }
type StatusBarUpdate = { visible?: boolean; text?: string; tone?: string; tooltip?: string }

let dir: string
let host: MockHost
let worker: TestWorker

const script = (name: string, lines: string[]) =>
  writeFileSync(join(dir, name), ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 })

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'open-pr-page-')))
  for (const name of ['alpha', 'beta']) mkdirSync(join(dir, name))
  writeFileSync(join(dir, 'gh.log'), '')
  writeFileSync(join(dir, 'open.log'), '')
  script('open', [`echo "$*" >> '${dir}/open.log'`])
  // Without /usr/bin, a test can never reach the real `gh` or `open`.
  process.env.PATH = `${dir}:/bin`
})

afterEach(async () => {
  mock.timers.reset()
  await worker.deactivate()
  rmSync(dir, { recursive: true, force: true })
})

/** Makes `gh` answer by workspace folder and arguments; the first matching prefix wins. */
const gh = (replies: Record<string, Reply>) => {
  const cases = Object.entries(replies).map(([call, { stdout = '', stderr = '', delay = 0 }], i) => {
    writeFileSync(join(dir, `out${i}`), stdout)
    writeFileSync(join(dir, `err${i}`), stderr)
    return `'${call}'*) sleep ${delay}; cat '${dir}/out${i}'; cat '${dir}/err${i}' >&2; exit ${stderr ? 1 : 0};;`
  })
  script('gh', [
    'call="${PWD##*/} $*"',
    `echo "$call" >> '${dir}/gh.log'`,
    'case "$call" in',
    ...cases,
    'esac',
    'echo "unexpected call: $call" >&2',
    'exit 1'
  ])
}

const pr = (number: number, fields: object = {}): Reply => ({
  stdout: JSON.stringify({
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    title: `Change ${number}`,
    state: 'OPEN',
    isDraft: false,
    ...fields
  })
})
const noPr: Reply = { stderr: 'no pull requests found for branch "feature"\n' }
const notFork: Reply = { stdout: '{"isFork":false,"owner":{"login":"acme"},"parent":null}' }

const context = (name: string) => ({
  workspaceId: name,
  branch: 'feature',
  displayName: name,
  terminals: []
})

const launch = async (focused: string | null, hostId = 'local') => {
  host = mockHost({
    results: {
      'workspace.readContext': focused && context(focused),
      'workspace.list': {
        workspaces: ['alpha', 'beta'].map((id) => ({
          id,
          kind: 'worktree',
          name: id,
          path: join(dir, id),
          branch: 'feature',
          hostId
        })),
        truncated: false
      },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  worker = await mountWorker(main, { host })
}

/** Moves the focus and resolves once the worker has finished looking the workspace up. */
const focus = async (name: string) => {
  host.respond('workspace.readContext', context(name))
  await worker.emit('workspace.changed', { context: context(name) })
}

const start = async (name: string, hostId?: string) => {
  await launch(null, hostId)
  await focus(name)
}

const agent = (state: 'working' | 'done') =>
  worker.emit('agent.status.changed', {
    workspaceId: 'alpha',
    paneKey: 'tab:pane',
    state,
    receivedAt: 1
  })

const updates = () => host.callsOf('statusBar.update') as StatusBarUpdate[]
/** What the status bar has shown, in order, without repeats. */
const history = () =>
  updates()
    .map(({ visible, text }) => (visible ? text : 'hidden'))
    .filter((shown, i, all) => shown !== all[i - 1])
const lines = (file: string) => readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean)
const opened = () => lines('open.log')
const notified = () => host.callsOf('notifications.show') as { title: string; body?: string }[]

const eventually = async (check: () => void) => {
  for (let left = 100; ; left--) {
    try {
      return check()
    } catch (error) {
      if (left === 0) throw error
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

test('shows the pull request of the workspace focused at startup and opens its page', async () => {
  gh({ 'alpha pr view': pr(20, { title: 'Fix the review' }) })
  await launch('alpha')
  await eventually(() => assert.deepEqual(history(), ['hidden', 'PR #20']))
  assert.match(updates().at(-1)?.tooltip ?? '', /Fix the review/)
  assert.deepEqual(opened(), [])

  await worker.command('open')
  assert.deepEqual(opened(), ['https://github.com/acme/app/pull/20'])
  assert.deepEqual(notified(), [])
  assert.deepEqual(worker.refusals, [])
})

test('stays hidden without a pull request, and the command says there is none', async () => {
  gh({ 'alpha pr view': noPr, 'alpha repo view': notFork })
  await start('alpha')
  await worker.command('open')
  assert.deepEqual(history(), ['hidden'])
  assert.deepEqual(opened(), [])
  assert.deepEqual(
    notified().map(({ title }) => title),
    ['このブランチの PR はまだありません']
  )
  assert.deepEqual(worker.refusals, [])
})

test('finds the pull request a fork opened in its parent repository', async () => {
  gh({
    'alpha pr view acme:feature --repo upstream/app': pr(7, {
      url: 'https://github.com/upstream/app/pull/7'
    }),
    'alpha pr view': noPr,
    'alpha repo view': {
      stdout:
        '{"isFork":true,"owner":{"login":"acme"},"parent":{"name":"app","owner":{"login":"upstream"}}}'
    }
  })
  await start('alpha')
  await worker.command('open')
  assert.deepEqual(history(), ['hidden', 'PR #7'])
  assert.deepEqual(opened(), ['https://github.com/upstream/app/pull/7'])
})

for (const [label, tone, fields] of [
  ['オープン', 'success', { state: 'OPEN' }],
  ['ドラフト', 'neutral', { state: 'OPEN', isDraft: true }],
  ['マージ済み', 'accent', { state: 'MERGED' }],
  ['クローズ', 'danger', { state: 'CLOSED' }]
] as const) {
  test(`tells a pull request apart by its state: ${label}`, async () => {
    gh({ 'alpha pr view': pr(1, fields) })
    await start('alpha')
    const { tone: shown, tooltip } = updates().at(-1) ?? {}
    assert.equal(shown, tone)
    assert.match(tooltip ?? '', new RegExp(label))
  })
}

test('shows a pull request with the longest title GitHub allows', async () => {
  gh({ 'alpha pr view': pr(1, { title: 'x'.repeat(256) }) })
  await start('alpha')
  assert.deepEqual(history(), ['hidden', 'PR #1'])
  assert.deepEqual(worker.refusals, [])
})

test('switching workspaces hides the previous pull request before showing the next', async () => {
  gh({ 'alpha pr view': pr(1), 'beta pr view': pr(2) })
  await start('alpha')
  await focus('beta')
  assert.deepEqual(history(), ['hidden', 'PR #1', 'hidden', 'PR #2'])
  await worker.command('open')
  assert.deepEqual(opened(), ['https://github.com/acme/app/pull/2'])
})

test('a slow answer for the previous workspace never replaces the current one', async () => {
  gh({ 'alpha pr view': { ...pr(1), delay: 0.5 }, 'beta pr view': pr(2) })
  await launch(null)
  const slow = focus('alpha')
  await eventually(() => assert.equal(lines('gh.log').length, 1))
  await focus('beta')
  await slow
  assert.deepEqual(history(), ['hidden', 'PR #2'])
})

test('does not look again when only the terminals of the workspace changed', async () => {
  gh({ 'alpha pr view': pr(1) })
  await start('alpha')
  await worker.emit('workspace.changed', {
    context: { ...context('alpha'), terminals: [{ id: 't1', title: 'zsh' }] }
  })
  assert.equal(lines('gh.log').length, 1)
  assert.deepEqual(history(), ['hidden', 'PR #1'])
})

test('shows a pull request the agent created once it stops working', async () => {
  gh({ 'alpha pr view': noPr, 'alpha repo view': notFork })
  await start('alpha')
  gh({ 'alpha pr view': pr(3) })
  await agent('working')
  assert.deepEqual(history(), ['hidden'])
  await agent('done')
  assert.deepEqual(history(), ['hidden', 'PR #3'])
})

test('notices within a minute a pull request created outside an agent', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  gh({ 'alpha pr view': noPr, 'alpha repo view': notFork })
  await start('alpha')
  gh({ 'alpha pr view': pr(4) })
  mock.timers.tick(60_000)
  await eventually(() => assert.deepEqual(history(), ['hidden', 'PR #4']))
})

test('keeps showing the pull request while gh fails, and logs why', async () => {
  gh({ 'alpha pr view': pr(5) })
  await start('alpha')
  gh({ 'alpha pr view': { stderr: 'error connecting to api.github.com\n' } })
  await agent('done')
  assert.deepEqual(history(), ['hidden', 'PR #5'])
  assert.match(worker.logs.join('\n'), /error connecting to api\.github\.com/)
})

test('the command tells why gh could not look the pull request up', async () => {
  gh({ 'alpha pr view': { stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' } })
  await start('alpha')
  await worker.command('open')
  assert.deepEqual(opened(), [])
  assert.equal(notified().length, 1)
  assert.match(notified()[0]?.body ?? '', /gh auth login/)
})

test('never runs gh here for a workspace on another machine', async () => {
  gh({ 'alpha pr view': pr(6) })
  await start('alpha', 'ssh:devbox')
  await worker.command('open')
  assert.deepEqual(lines('gh.log'), [])
  assert.deepEqual(history(), ['hidden'])
  assert.match(notified()[0]?.body ?? '', /リモート/)
})
