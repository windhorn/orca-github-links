// Runs the worker against Orca's stand-in host, with fake `gh`, `orca` and `open` commands on PATH.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import type { MockHost, TestWorker } from 'orca/testing'
import * as main from './worker'

type Reply = { stdout?: string; stderr?: string; code?: number; delay?: number }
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
  for (const name of ['gh', 'orca', 'open']) writeFileSync(join(dir, `${name}.log`), '')
  script('open', [`echo "$*" >> '${dir}/open.log'`])
  orca()
  // Without /usr/bin, a test can never reach the real `gh`, `orca` or `open`.
  process.env.PATH = `${dir}:/bin`
})

afterEach(async () => {
  mock.timers.reset()
  await worker.deactivate()
  rmSync(dir, { recursive: true, force: true })
})

/** Makes a command answer by a part of the folder it runs in and its arguments; the first match wins. */
const fake = (name: string, replies: Record<string, Reply>) => {
  const cases = Object.entries(replies).map(([call, reply], i) => {
    const { stdout = '', stderr = '', code = stderr ? 1 : 0, delay = 0 } = reply
    const [out, err] = [join(dir, `${name}.out${i}`), join(dir, `${name}.err${i}`)]
    writeFileSync(out, stdout)
    writeFileSync(err, stderr)
    return `*'${call}'*) sleep ${delay}; cat '${out}'; cat '${err}' >&2; exit ${code};;`
  })
  script(name, [
    'call="${PWD##*/} $*"',
    `echo "$call" >> '${dir}/${name}.log'`,
    'case "$call" in',
    ...cases,
    'esac',
    'echo "unexpected call: $call" >&2',
    'exit 1'
  ])
}

// No issue is linked to a pull request unless a reply says so.
const gh = (replies: Record<string, Reply>) => fake('gh', { ...replies, 'api graphql': linked() })

/** Makes `orca` answer what each workspace is linked to: nothing, unless a reply says so. */
const orca = (replies: Record<string, Reply> = {}) => {
  const calls = ['alpha', 'beta'].map((name) => [
    `reference list --worktree path:${join(dir, name)} --json`,
    replies[name] ?? references()
  ])
  fake('orca', Object.fromEntries(calls))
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
const withoutPr = { 'pr view': noPr, 'repo view': notFork }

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
/** What `gh` answers when asked for one issue; it says '' where GitHub says null. */
const view = (issue: { stateReason?: string | null }): Reply => ({
  stdout: JSON.stringify({ ...issue, stateReason: issue.stateReason ?? '' })
})
/** The replies to `gh` calls that look the issues up by their addresses. */
const views = (...issues: ReturnType<typeof issue>[]) =>
  Object.fromEntries(issues.map((issue) => [`issue view ${issue.url} `, view(issue)]))

/** What a workspace is linked to in Orca: a GitHub issue, unless the fields say otherwise. */
const link = (number: number, fields: object = {}) => ({
  key: `key of ${number}`,
  provider: 'github',
  type: 'issue',
  number,
  url: `https://github.com/acme/app/issues/${number}`,
  ...fields
})
/** What `orca` answers when asked for the links of a workspace. */
const references = (...references: object[]): Reply => ({
  stdout: JSON.stringify({ ok: true, result: { references } })
})

const context = (name: string) => ({
  workspaceId: name,
  branch: 'feature',
  displayName: name,
  terminals: []
})

const launch = async (focused: string | null, fields: object = {}) => {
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
          hostId: 'local',
          ...fields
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

const start = async (name: string, fields?: object) => {
  await launch(null, fields)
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
/** The pages opened, in order, whether one by one or several at once. */
const opened = () => lines('open.log').flatMap((line) => line.split(' '))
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

test('never runs gh or orca here for a workspace on another machine', async () => {
  gh({ 'alpha pr view': pr(6) })
  await start('alpha', { hostId: 'ssh:devbox' })
  await worker.command('open')
  assert.deepEqual([...lines('gh.log'), ...lines('orca.log')], [])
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

test('counts the issues that do not fit and opens them together', async () => {
  gh({
    'alpha pr view': pr(20),
    'app/pull/20': linked(...[1, 2, 3, 4, 5, 6].map((number) => issue(number)))
  })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #20', 'Issue #1', 'Issue #2', 'Issue #3', '他 3 件'])
  assert.match(items().at(-1)?.tooltip ?? '', /#4.*#5.*#6/)
  await click('他 3 件')
  assert.deepEqual(opened(), [
    'https://github.com/acme/app/issues/4',
    'https://github.com/acme/app/issues/5',
    'https://github.com/acme/app/issues/6'
  ])
  assert.deepEqual(worker.refusals, [])
})

test('counts the issues however many there are', async () => {
  const issues = Array.from({ length: 100 }, (_, i) => issue(1001 + i))
  gh({ 'alpha pr view': pr(20), 'app/pull/20': linked(...issues) })
  await start('alpha')
  assert.equal(texts().at(-1), '他 97 件')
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
    ['関連する Issue は 0 件です']
  )
  assert.deepEqual(worker.refusals, [])
})

test('the issue command tells how to relate an issue when there is none', async () => {
  gh(withoutPr)
  await start('alpha')
  await worker.command('open-issue-1')
  assert.deepEqual(texts(), [])
  assert.deepEqual(opened(), [])
  assert.equal(notified().length, 1)
  assert.equal(notified()[0]?.title, '関連する Issue は 0 件です')
  assert.match(notified()[0]?.body ?? '', /ワークスペース.*リンク.*Closes/)
  assert.deepEqual(worker.refusals, [])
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

test('shows the issues linked to the workspace before it has a pull request, and opens the one clicked', async () => {
  orca({ alpha: references(link(3), link(5)) })
  gh({
    ...withoutPr,
    ...views(
      issue(3, { title: 'Show the issues' }),
      issue(5, { state: 'CLOSED', stateReason: 'COMPLETED' })
    )
  })
  await start('alpha')
  assert.deepEqual(texts(), ['Issue #3', 'Issue #5'])
  assert.deepEqual(
    items().map(({ tone }) => tone),
    ['success', 'accent']
  )
  assert.match(items()[0]?.tooltip ?? '', /Show the issues/)

  await click('Issue #5')
  assert.deepEqual(opened(), ['https://github.com/acme/app/issues/5'])
  assert.deepEqual(notified(), [])
  assert.deepEqual(worker.logs, [])
  assert.deepEqual(worker.refusals, [])
})

test('shows an issue once when both the workspace and the pull request are linked to it', async () => {
  orca({ alpha: references(link(5)) })
  gh({
    'alpha pr view': pr(20),
    'app/pull/20': linked(issue(3), issue(5)),
    ...views(issue(5))
  })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #20', 'Issue #5', 'Issue #3'])
})

test('leaves out what the workspace is linked to besides GitHub issues', async () => {
  orca({
    alpha: references(
      link(20, { type: 'pr', url: 'https://github.com/acme/app/pull/20' }),
      link(8, { provider: 'gitlab', url: 'https://gitlab.com/acme/app/-/issues/8' }),
      link(0, { provider: 'linear', url: 'https://linear.app/acme/issue/APP-9' }),
      link(3)
    )
  })
  gh({ ...withoutPr, ...views(issue(3)) })
  await start('alpha')
  assert.deepEqual(texts(), ['Issue #3'])
  assert.deepEqual(worker.logs, [])
})

test('finds an issue linked by its number alone in the repository of the workspace', async () => {
  orca({ alpha: references(link(3, { url: undefined })) })
  gh({ ...withoutPr, 'alpha issue view 3 ': view(issue(3)) })
  await start('alpha')
  await click('Issue #3')
  assert.deepEqual(opened(), ['https://github.com/acme/app/issues/3'])
})

test('never takes an issue linked by its number alone for that number in another repository', async () => {
  const byNumber = references(link(3, { url: undefined }))
  orca({ alpha: byNumber, beta: byNumber })
  gh({
    ...withoutPr,
    'alpha issue view 3 ': view(issue(3)),
    'beta issue view 3 ': { stderr: 'gh: API rate limit exceeded\n' }
  })
  await start('alpha')
  assert.deepEqual(texts(), ['Issue #3'])
  await focus('beta')
  assert.deepEqual(texts(), [])
})

test('shows a linked issue gh cannot look up as Orca knows it, logs why, and still opens it', async () => {
  // Orca knows the title of an issue picked in its dialog, not of one added by its address.
  orca({ alpha: references(link(3, { title: 'Show the issues' }), link(4), link(5)) })
  const refusal = { stderr: 'GraphQL: Could not resolve to a Repository\n' }
  gh({
    ...withoutPr,
    'app/issues/3': refusal,
    'app/issues/4': refusal,
    ...views(issue(5))
  })
  await start('alpha')
  assert.deepEqual(texts(), ['Issue #3', 'Issue #4', 'Issue #5'])
  assert.deepEqual(
    items().map(({ tone }) => tone),
    ['neutral', 'neutral', 'success']
  )
  assert.match(items()[0]?.tooltip ?? '', /状態不明.*Show the issues/)
  assert.match(items()[1]?.tooltip ?? '', /状態不明.*app\/issues\/4/)
  assert.match(worker.logs.join('\n'), /Could not resolve to a Repository/)
  await click('Issue #3')
  assert.deepEqual(opened(), ['https://github.com/acme/app/issues/3'])
  assert.deepEqual(worker.refusals, [])
})

test('keeps the linked issues as they were while gh cannot look them up', async () => {
  orca({ alpha: references(link(3), link(5, { url: undefined })) })
  gh({ ...withoutPr, ...views(issue(3)), 'alpha issue view 5 ': view(issue(5)) })
  await start('alpha')
  const before = items()
  assert.deepEqual(texts(), ['Issue #3', 'Issue #5'])
  gh({ alpha: { stderr: 'gh: API rate limit exceeded\n' } })
  await agent('done')
  assert.deepEqual(items(), before)
  assert.match(worker.logs.join('\n'), /API rate limit exceeded/)
})

test('shows the linked issues while gh cannot look the pull request up', async () => {
  orca({ alpha: references(link(3)) })
  gh({ 'alpha pr view': { stderr: 'no git remotes found\n' }, ...views(issue(3)) })
  await start('alpha')
  assert.deepEqual(texts(), ['Issue #3'])
  assert.match(worker.logs.join('\n'), /no git remotes found/)
})

test('shows the issues of the pull request while orca cannot list the links, and logs that', async () => {
  // With --json, `orca` tells its errors on stdout.
  fake('orca', { 'reference list': { stdout: '{"ok":false}', code: 1 } })
  gh({ 'alpha pr view': pr(20), 'app/pull/20': linked(issue(3)) })
  await start('alpha')
  assert.deepEqual(texts(), ['PR #20', 'Issue #3'])
  assert.match(worker.logs.join('\n'), /orca reference list/)
})

test('shows the issues linked to a workspace that has no branch', async () => {
  orca({ alpha: references(link(3)) })
  gh(views(issue(3)))
  await start('alpha', { kind: 'folder', branch: null })
  assert.deepEqual(texts(), ['Issue #3'])
  assert.deepEqual(worker.logs, [])
})

test('shows the linked issues without waiting for the pull request', async () => {
  orca({ alpha: references(link(3)) })
  gh({ 'alpha pr view': { ...pr(20), delay: 0.5 }, ...views(issue(3)) })
  await launch(null)
  const looking = focus('alpha')
  await eventually(() => assert.deepEqual(texts(), ['Issue #3']))
  await looking
  assert.deepEqual(texts(), ['PR #20', 'Issue #3'])
})

test('switching workspaces hides the previous linked issues before showing the next', async () => {
  orca({ alpha: references(link(3), link(5)), beta: references(link(8)) })
  gh({ ...withoutPr, ...views(issue(3), issue(5), issue(8)) })
  await start('alpha')
  await focus('beta')
  assert.deepEqual(history('issue-1'), ['hidden', 'Issue #3', 'hidden', 'Issue #8'])
  assert.deepEqual(history('issue-2'), ['hidden', 'Issue #5', 'hidden'])
})

test('a slow answer about the previous linked issues never shows them on the current workspace', async () => {
  orca({ alpha: references(link(3)) })
  gh({ ...withoutPr, 'app/issues/3': { ...view(issue(3)), delay: 0.5 } })
  await launch(null)
  const slow = focus('alpha')
  await eventually(() => assert.match(lines('gh.log').join('\n'), /app\/issues\/3/))
  await focus('beta')
  await slow
  assert.deepEqual(history('issue-1'), ['hidden'])
})

test('looking again leaves the issues in place', async () => {
  orca({ alpha: references(link(3)) })
  gh({ 'alpha pr view': pr(20), 'app/pull/20': linked(issue(5)), ...views(issue(3)) })
  await start('alpha')
  const before = [history('issue-1'), history('issue-2')]
  await agent('done')
  assert.deepEqual([history('issue-1'), history('issue-2')], before)
  assert.deepEqual(texts(), ['PR #20', 'Issue #3', 'Issue #5'])
})

test('follows the issues linked to the workspace and unlinked since the last look', async () => {
  gh({ ...withoutPr, ...views(issue(3), issue(5)) })
  await start('alpha')
  orca({ alpha: references(link(3), link(5)) })
  await agent('done')
  assert.deepEqual(texts(), ['Issue #3', 'Issue #5'])
  orca({ alpha: references(link(5)) })
  await agent('done')
  assert.deepEqual(texts(), ['Issue #5'])
})

test('the issue command opens an issue linked to the workspace since the last look', async () => {
  gh({ ...withoutPr, ...views(issue(3)) })
  await start('alpha')
  orca({ alpha: references(link(3)) })
  await worker.command('open-issue-1')
  assert.deepEqual(opened(), ['https://github.com/acme/app/issues/3'])
  assert.deepEqual(notified(), [])
})
