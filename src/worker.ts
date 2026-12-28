import type { HostParams, HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  findIssue,
  findIssueLinks,
  findPullRequestIssues,
  type Issue,
  type IssueLink
} from './issue'
import { findPullRequest, type PullRequest } from './pull-request'
import { openInBrowser } from './run'

type Context = HostResult<'workspace.readContext'>
type Workspace = HostResult<'workspace.list'>['workspaces'][number]
type Notice = HostParams<'notifications.show'>
/** How the status bar shows something on GitHub, and the pages a click opens. */
type Item = Required<Pick<HostParams<'statusBar.update'>, 'icon' | 'text' | 'tone' | 'tooltip'>> & {
  urls: string[]
}

/** Orca reports no event for a PR opened or merged, or an issue linked, outside an agent. */
const REFRESH_MS = 60_000
/** How many items the manifest has for issues: `issue-1` and up, which run `open-issue-1` and up. */
const ISSUE_ITEMS = 4
const HOW_TO_RELATE =
  'ワークスペースに Issue をリンクするか、PR の説明に「Closes #番号」と書くと、関連付けられます。'

const stateOf = ({ state, isDraft }: PullRequest) => {
  if (state === 'MERGED') return { tone: 'accent', label: 'マージ済み' } as const
  if (state === 'CLOSED') return { tone: 'danger', label: 'クローズ' } as const
  if (isDraft) return { tone: 'neutral', label: 'ドラフト' } as const
  return { tone: 'success', label: 'オープン' } as const
}

const issueStateOf = ({ state, stateReason }: Issue) => {
  if (!state) return { tone: 'neutral', label: '状態不明' } as const
  if (state === 'OPEN') return { tone: 'success', label: 'オープン' } as const
  if (stateReason === 'COMPLETED') return { tone: 'accent', label: '完了' } as const
  return { tone: 'neutral', label: 'クローズ' } as const
}

const pullRequestItem = (pr: PullRequest): Item => {
  const { tone, label } = stateOf(pr)
  const tooltip = `GitHub で開く（${label}）: ${pr.title}`
  return { icon: 'branch', text: `PR #${pr.number}`, tone, tooltip, urls: [pr.url] }
}

const issueItem = (issue: Issue): Item => {
  const { tone, label } = issueStateOf(issue)
  const tooltip = `GitHub で開く（${label}）: ${issue.title}`
  return { icon: 'link', text: `Issue #${issue.number}`, tone, tooltip, urls: [issue.url] }
}

/** An item for each issue; when they do not all fit, the last one opens the rest together. */
const issueItems = (issues: Issue[]): Item[] => {
  // The workspace and its PR are often linked to the same issue.
  const unique = [...new Map(issues.map((issue) => [issue.url, issue])).values()]
  if (unique.length <= ISSUE_ITEMS) return unique.map(issueItem)
  const rest = unique.slice(ISSUE_ITEMS - 1)
  const text = `他 ${rest.length} 件`
  const tooltip = `GitHub でまとめて開く: ${rest.map(({ number }) => `#${number}`).join(' ')}`
  const urls = rest.map(({ url }) => url)
  const fitting = unique.slice(0, ISSUE_ITEMS - 1).map(issueItem)
  return [...fitting, { icon: 'more', text, tone: 'neutral', tooltip, urls }]
}

/** An issue gh cannot look up, as far as Orca knows it. Without its address, it cannot be opened. */
const unknownIssue = ({ number, url, title }: IssueLink): Issue[] =>
  url ? [{ number, url, title: title ?? url, state: null, stateReason: null }] : []

const keyOf = (context: Context) => JSON.stringify([context?.workspaceId, context?.branch])
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export default function activate(orca: OrcaWorkerApi): void {
  let focused: string | undefined
  let latest = 0
  let shown: PullRequest | null = null
  // Apart, so that neither waits for the other, nor is lost when the other cannot be looked up.
  let workspaceIssues: Issue[] = []
  let pullRequestIssues: Issue[] = []
  /** What GitHub last said about the issues linked in Orca. */
  const known = new Map<string, Issue>()

  /** Does a part of a refresh. When it fails, what is shown stays: it is still about the workspace. */
  const attempt = async (part: () => Promise<void>) => {
    try {
      await part()
    } catch (error) {
      orca.log(reasonOf(error))
    }
  }

  const showItem = async (id: string, item?: Item) => {
    if (!item) {
      await orca.host.call('statusBar.update', { id, visible: false })
      return
    }
    const { urls, ...look } = item
    // Orca refuses a tooltip over 256 characters, and a title alone can have that many.
    const tooltip = look.tooltip.slice(0, 256)
    await orca.host.call('statusBar.update', { id, visible: true, ...look, tooltip })
  }

  const show = async (pr: PullRequest | null) => {
    shown = pr
    await showItem('pr', pr ? pullRequestItem(pr) : undefined)
  }

  const shownIssues = () => issueItems([...workspaceIssues, ...pullRequestIssues])
  const showIssues = async () => {
    const items = shownIssues()
    const ids = Array.from({ length: ISSUE_ITEMS }, (_, i) => `issue-${i + 1}`)
    // Called together: waiting in between could mix them with what a newer refresh shows.
    await Promise.all(ids.map((id, i) => showItem(id, items[i])))
  }

  const findWorkspace = async (context: Context) => {
    const { workspaces } = await orca.host.call('workspace.list')
    const workspace = workspaces.find(({ id }) => id === context?.workspaceId)
    if (workspace?.hostId && workspace.hostId !== 'local') {
      throw new Error('リモートのワークスペースには対応していません。')
    }
    return workspace
  }

  const pullRequestOf = async (workspace?: Workspace) =>
    workspace?.branch ? findPullRequest(workspace.path, workspace.branch) : null

  /** The issues linked to the workspace in Orca. */
  const issuesOf = async (workspace?: Workspace) => {
    if (!workspace) return []
    const { path } = workspace
    const idOf = ({ number, url }: IssueLink) => url ?? `${path}#${number}`
    const links = await findIssueLinks(path)
    const lookUp = (link: IssueLink) =>
      attempt(async () => void known.set(idOf(link), await findIssue(path, link)))
    await Promise.all(links.map(lookUp))
    return links.flatMap((link) => known.get(idOf(link)) ?? unknownIssue(link))
  }

  const refresh = () =>
    attempt(async () => {
      const started = ++latest
      // A lookup started since then knows better, and may be for another workspace.
      const isOutdated = () => started !== latest

      const context = await orca.host.call('workspace.readContext')
      if (keyOf(context) !== focused) {
        focused = keyOf(context)
        workspaceIssues = []
        pullRequestIssues = []
        await Promise.all([show(null), showIssues()])
      }
      const workspace = await findWorkspace(context)
      await Promise.all([
        attempt(async () => {
          const issues = await issuesOf(workspace)
          if (isOutdated()) return
          workspaceIssues = issues
          await showIssues()
        }),
        attempt(async () => {
          const pr = await pullRequestOf(workspace)
          if (isOutdated()) return
          await show(pr)
          const issues = pr ? await findPullRequestIssues(pr) : []
          if (isOutdated()) return
          pullRequestIssues = issues
          await showIssues()
        })
      ])
    })

  /** A command that opens the pages `find` gives, or shows the notice it gives when there are none. */
  const register = (command: string, failure: string, find: () => Promise<string[] | Notice>) =>
    orca.commands.register(command, async () => {
      try {
        const found = await find()
        if (Array.isArray(found)) await openInBrowser(found)
        else await orca.host.call('notifications.show', found)
      } catch (error) {
        await orca.host.call('notifications.show', { title: failure, body: reasonOf(error) })
      }
    })

  // What the status bar does not show is looked up now: it may be there since the last refresh.
  const focusedWorkspace = async () => findWorkspace(await orca.host.call('workspace.readContext'))
  const lookUpIssues = async () => {
    const workspace = await focusedWorkspace()
    const pr = await pullRequestOf(workspace)
    const found = await Promise.all([issuesOf(workspace), pr ? findPullRequestIssues(pr) : []])
    return issueItems(found.flat())
  }

  register('open', 'PR を開けませんでした', async () => {
    const pr = shown ?? (await pullRequestOf(await focusedWorkspace()))
    return pr ? [pr.url] : { title: 'このブランチの PR はまだありません' }
  })
  for (let i = 0; i < ISSUE_ITEMS; i++) {
    register(`open-issue-${i + 1}`, 'Issue を開けませんでした', async () => {
      const items = shownIssues()[i] ? shownIssues() : await lookUpIssues()
      const title = `関連する Issue は ${items.length} 件です`
      return items[i]?.urls ?? { title, body: HOW_TO_RELATE }
    })
  }

  orca.events.on('workspace.changed', async ({ context }) => {
    // Fires once at startup, and also when a terminal opens, closes or is renamed.
    if (keyOf(context) !== focused) await refresh()
  })
  orca.events.on('agent.status.changed', async ({ state }) => {
    // An agent that stopped working may have just opened a PR.
    if (state !== 'working') await refresh()
  })
  setInterval(refresh, REFRESH_MS).unref()
}
