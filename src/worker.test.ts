// Runs the worker against Orca's stand-in host, with fake `gh` and `open` commands on PATH.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import type { MockHost, TestWorker } from 'orca/testing'
import * as main from './worker'

type Reply = { stdout?: string; stderr?: string; delay?: number }
type StatusBarUpdate = {
  id: string
  visible?: boolean
  text?: string
  tone?: string
  tooltip?: string
}

const manifest: { contributes: { statusBarItems: { id: string; command: string }[] } } = JSON.parse(
  readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')
)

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

/** Makes `gh` answer by a part of the workspace folder and arguments; the first match wins. */
const gh = (replies: Record<string, Reply>) => {
  // No issue is linked to a pull request unless a reply says so.
  const all = Object.entries({ ...replies, 'api graphql': linked() })
  const cases = all.map(([call, { stdout = '', stderr = '', delay = 0 }], i) => {
    writeFileSync(join(dir, `out${i}`), stdout)
    writeFileSync(join(dir, `err${i}`), stderr)
    return `*'${call}'*) sleep ${delay}; cat '${dir}/out${i}'; cat '${dir}/err${i}' >&2; exit ${stderr ? 1 : 0};;`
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

const issue = (number: number, fields: object = {}) => ({
  number,
  url: `https://github.com/acme/app/issues/${number}`,
  title: `Problem ${number}`,
  state: 'OPEN',
  stateReason: null,
  ...fields
})
/** What GitHub answers when asked for the issues linked to a pull request. */
const linked = (...nodes: object[]): Reply => ({
  stdout: JSON.stringify({
    data: { resource: { closingIssuesReferences: { totalCount: nodes.length, nodes } } }
  })
})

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

const updates = (id = 'pr') =>
  (host.callsOf('statusBar.update') as StatusBarUpdate[]).filter((update) => update.id === id)
/** What an item of the status bar has shown, in order, without repeats. */
const history = (id?: string) =>
  updates(id)
    .map(({ visible, text }) => (visible ? text : 'hidden'))
    .filter((shown, i, all) => shown !== all[i - 1])
/** The items the status bar shows now, from left to right, with the command a click runs. */
const items = () =>
  manifest.contributes.statusBarItems.flatMap(({ id, command }) => {
    const item = updates(id).at(-1)
    return item?.visible ? [{ ...item, command }] : []
  })
const texts = () => items().map(({ text }) => text)
const click = async (text: string) => {
  const item = items().find((item) => item.text === text)
  assert(item, `the status bar does not show ${text}`)
  await worker.command(item.command)
}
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
  gh({ 'alpha pr view': pr(20, { title: 'Fix the review' }), 'app/pull/20': linked(issue(3)) })
  await launch('alpha')
  await eventually(() => assert.deepEqual(texts(), ['PR #20', 'Issue #3']))
  assert.deepEqual(history(), ['hidden', 'PR #20'])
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
  const calls = lines('gh.log')
  await worker.emit('workspace.changed', {
    context: { ...context('alpha'), terminals: [{ id: 't1', title: 'zsh' }] }
  })
  assert.deepEqual(lines('gh.log'), calls)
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
  gh({ 'alpha pr view': pr(4), 'app/pull/4': linked(issue(3)) })
  mock.timers.tick(60_000)
  await eventually(() => assert.deepEqual(texts(), ['PR #4', 'Issue #3']))
  assert.deepEqual(history(), ['hidden', 'PR #4'])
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

test('shows every issue linked to the pull request beside it and opens the one clicked', async () => {
  gh({
    'alpha pr view': pr(20),
    'app/pull/20': linked(issue(3, { title: 'Show the issues' }), issue(5))
  })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #20', 'Issue #3', 'Issue #5'])
  assert.match(items()[1]?.tooltip ?? '', /Show the issues/)
  assert.deepEqual(opened(), [])

  await click('Issue #5')
  await click('Issue #3')
  assert.deepEqual(opened(), [
    'https://github.com/acme/app/issues/5',
    'https://github.com/acme/app/issues/3'
  ])
  assert.deepEqual(notified(), [])
  assert.deepEqual(worker.refusals, [])
})

test('shows each of four linked issues', async () => {
  gh({
    'alpha pr view': pr(20),
    'app/pull/20': linked(...[1, 2, 3, 4].map((number) => issue(number)))
  })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #20', 'Issue #1', 'Issue #2', 'Issue #3', 'Issue #4'])
  await click('Issue #4')
  assert.deepEqual(opened(), ['https://github.com/acme/app/issues/4'])
})

test('counts the linked issues that do not fit and leads to the pull request, which lists them', async () => {
  gh({
    'alpha pr view': pr(20),
    'app/pull/20': linked(...[1, 2, 3, 4, 5, 6].map((number) => issue(number)))
  })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #20', 'Issue #1', 'Issue #2', 'Issue #3', '他 3 件'])
  await click('他 3 件')
  assert.deepEqual(opened(), ['https://github.com/acme/app/pull/20'])
  assert.deepEqual(worker.refusals, [])
})

test('shows the pull request alone when no issue is linked, and the issue command says so', async () => {
  gh({ 'alpha pr view': pr(20), 'app/pull/20': linked() })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #20'])
  await worker.command('open-issue-1')
  assert.deepEqual(opened(), [])
  assert.deepEqual(
    notified().map(({ title }) => title),
    ['この PR に関連する Issue は 0 件です']
  )
  assert.deepEqual(worker.refusals, [])
})

test('the issue command says when there is no pull request to find issues by', async () => {
  gh({ 'alpha pr view': noPr, 'alpha repo view': notFork })
  await start('alpha')
  await worker.command('open-issue-1')
  assert.deepEqual(texts(), [])
  assert.deepEqual(opened(), [])
  assert.deepEqual(
    notified().map(({ title }) => title),
    ['このブランチの PR はまだありません']
  )
})

for (const [label, tone, fields] of [
  ['オープン', 'success', { state: 'OPEN', stateReason: 'REOPENED' }],
  ['完了', 'accent', { state: 'CLOSED', stateReason: 'COMPLETED' }],
  ['クローズ', 'neutral', { state: 'CLOSED', stateReason: 'NOT_PLANNED' }],
  ['クローズ', 'neutral', { state: 'CLOSED', stateReason: 'DUPLICATE' }]
] as const) {
  test(`tells an issue apart by its state: ${fields.stateReason}`, async () => {
    gh({ 'alpha pr view': pr(1), 'app/pull/1': linked(issue(3, fields)) })
    await start('alpha')
    const { text, tone: shown, tooltip } = items()[1] ?? {}
    assert.equal(text, 'Issue #3')
    assert.equal(shown, tone)
    assert.match(tooltip ?? '', new RegExp(label))
  })
}

test('shows an issue with the longest title GitHub allows', async () => {
  gh({ 'alpha pr view': pr(1), 'app/pull/1': linked(issue(3, { title: 'x'.repeat(256) })) })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #1', 'Issue #3'])
  assert.deepEqual(worker.refusals, [])
})

test('shows the pull request without waiting for its issues', async () => {
  gh({ 'alpha pr view': pr(1), 'app/pull/1': { ...linked(issue(3)), delay: 0.5 } })
  await launch(null)
  const looking = focus('alpha')
  await eventually(() => assert.deepEqual(texts(), ['PR #1']))
  await looking
  assert.deepEqual(texts(), ['PR #1', 'Issue #3'])
})

test('switching workspaces hides the previous issues before showing the next', async () => {
  gh({
    'alpha pr view': pr(1),
    'app/pull/1': linked(issue(3), issue(5)),
    'beta pr view': pr(2),
    'app/pull/2': linked(issue(8))
  })
  await start('alpha')
  await focus('beta')
  assert.deepEqual(history('issue-1'), ['hidden', 'Issue #3', 'hidden', 'Issue #8'])
  assert.deepEqual(texts(), ['PR #2', 'Issue #8'])
  await click('Issue #8')
  assert.deepEqual(opened(), ['https://github.com/acme/app/issues/8'])
})

test('a slow answer about the previous issues never shows them on the current workspace', async () => {
  gh({
    'alpha pr view': pr(1),
    'app/pull/1': { ...linked(issue(3)), delay: 0.5 },
    'beta pr view': pr(2)
  })
  await launch(null)
  const slow = focus('alpha')
  await eventually(() => assert.match(lines('gh.log').join('\n'), /app\/pull\/1/))
  await focus('beta')
  await slow
  assert.deepEqual(history('issue-1'), ['hidden'])
  assert.deepEqual(texts(), ['PR #2'])
})

test('follows the issues linked and unlinked since the last look', async () => {
  gh({ 'alpha pr view': pr(1), 'app/pull/1': linked(issue(3), issue(5)) })
  await start('alpha')
  gh({ 'alpha pr view': pr(1), 'app/pull/1': linked(issue(5)) })
  await agent('done')
  assert.deepEqual(texts(), ['PR #1', 'Issue #5'])
  gh({ 'alpha pr view': pr(1), 'app/pull/1': linked(issue(5), issue(8)) })
  await agent('done')
  assert.deepEqual(texts(), ['PR #1', 'Issue #5', 'Issue #8'])
})

test('the issue command opens an issue linked since the last look', async () => {
  gh({ 'alpha pr view': pr(1) })
  await start('alpha')
  gh({ 'alpha pr view': pr(1), 'app/pull/1': linked(issue(3)) })
  await worker.command('open-issue-1')
  assert.deepEqual(opened(), ['https://github.com/acme/app/issues/3'])
  assert.deepEqual(notified(), [])
})

test('keeps showing the issues while gh cannot look them up, logs why, and follows the pull request', async () => {
  gh({ 'alpha pr view': pr(5), 'app/pull/5': linked(issue(3)) })
  await start('alpha')
  gh({
    'alpha pr view': pr(5, { state: 'MERGED' }),
    'app/pull/5': { stderr: 'gh: API rate limit exceeded\n' }
  })
  await agent('done')
  assert.deepEqual(texts(), ['PR #5', 'Issue #3'])
  assert.equal(items()[0]?.tone, 'accent')
  assert.match(worker.logs.join('\n'), /API rate limit exceeded/)
})

test('the issue command tells why gh could not look the issues up', async () => {
  gh({ 'alpha pr view': pr(5), 'app/pull/5': { stderr: 'gh: API rate limit exceeded\n' } })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #5'])
  await worker.command('open-issue-1')
  assert.deepEqual(opened(), [])
  assert.equal(notified().length, 1)
  assert.match(notified()[0]?.body ?? '', /API rate limit exceeded/)
})

test('asks the GitHub server the pull request is on for its issues', async () => {
  gh({
    'alpha pr view': pr(9, { url: 'https://github.example.com/acme/app/pull/9' }),
    '--hostname github.example.com': linked(issue(3))
  })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #9', 'Issue #3'])
})
