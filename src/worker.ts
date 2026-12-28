import type { HostParams, HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  findLinkedIssues,
  findPullRequest,
  openInBrowser,
  type Issue,
  type PullRequest
} from './pull-request'

type Context = HostResult<'workspace.readContext'>
/** A page on GitHub, and how the status bar shows it. */
type Link = Pick<HostParams<'statusBar.update'>, 'icon' | 'text' | 'tone' | 'tooltip'> & {
  url: string
}

/** Orca reports no event for a PR opened or merged in its own dialog, a terminal or the browser. */
const REFRESH_MS = 60_000
/** How many items the manifest has for issues: `issue-1` and up, which run `open-issue-1` and up. */
const ISSUE_ITEMS = 4

const stateOf = ({ state, isDraft }: PullRequest) => {
  if (state === 'MERGED') return { tone: 'accent', label: 'マージ済み' } as const
  if (state === 'CLOSED') return { tone: 'danger', label: 'クローズ' } as const
  if (isDraft) return { tone: 'neutral', label: 'ドラフト' } as const
  return { tone: 'success', label: 'オープン' } as const
}

const issueStateOf = ({ state, stateReason }: Issue) => {
  if (state === 'OPEN') return { tone: 'success', label: 'オープン' } as const
  if (stateReason === 'COMPLETED') return { tone: 'accent', label: '完了' } as const
  return { tone: 'neutral', label: 'クローズ' } as const
}

/** Cut short: Orca refuses a tooltip over 256 characters, and a title alone can have that many. */
const tooltipOf = (label: string, title: string) =>
  `GitHub で開く（${label}）: ${title}`.slice(0, 256)

const pullRequestLink = (pr: PullRequest): Link => {
  const { tone, label } = stateOf(pr)
  const tooltip = tooltipOf(label, pr.title)
  return { icon: 'branch', text: `PR #${pr.number}`, tone, tooltip, url: pr.url }
}

const issueLink = (issue: Issue): Link => {
  const { tone, label } = issueStateOf(issue)
  const tooltip = tooltipOf(label, issue.title)
  return { icon: 'link', text: `Issue #${issue.number}`, tone, tooltip, url: issue.url }
}

/** A link to each issue; when they do not all fit, the last leads to the PR, which lists them. */
const findIssueLinks = async (pr: PullRequest): Promise<Link[]> => {
  const { totalCount, nodes } = await findLinkedIssues(pr, ISSUE_ITEMS)
  const links = nodes.map(issueLink)
  if (totalCount <= ISSUE_ITEMS) return links
  const fitting = links.slice(0, ISSUE_ITEMS - 1)
  const text = `他 ${totalCount - fitting.length} 件`
  const tooltip = `PR のページで、関連する Issue ${totalCount} 件をすべて見る`
  return [...fitting, { icon: 'more', text, tone: 'neutral', tooltip, url: pr.url }]
}

const keyOf = (context: Context) => JSON.stringify([context?.workspaceId, context?.branch])
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export default function activate(orca: OrcaWorkerApi): void {
  let focused: string | undefined
  let shown: PullRequest | null = null
  let shownIssues: Link[] = []
  let latest = 0

  const showItem = async (id: string, link?: Link) => {
    if (!link) {
      await orca.host.call('statusBar.update', { id, visible: false })
      return
    }
    const { url, ...look } = link
    await orca.host.call('statusBar.update', { id, visible: true, ...look })
  }

  const show = async (pr: PullRequest | null) => {
    shown = pr
    await showItem('pr', pr ? pullRequestLink(pr) : undefined)
  }

  const showIssues = async (links: Link[]) => {
    shownIssues = links
    const ids = Array.from({ length: ISSUE_ITEMS }, (_, i) => `issue-${i + 1}`)
    // Called together: waiting in between could mix them with what a newer refresh shows.
    await Promise.all(ids.map((id, i) => showItem(id, links[i])))
  }

  const lookUp = async (context: Context) => {
    const { workspaces } = await orca.host.call('workspace.list')
    const workspace = workspaces.find(({ id }) => id === context?.workspaceId)
    if (!workspace?.branch) return null
    if (workspace.hostId && workspace.hostId !== 'local') {
      throw new Error('リモートのワークスペースには対応していません。')
    }
    return findPullRequest(workspace.path, workspace.branch)
  }

  const refresh = async () => {
    const started = ++latest
    try {
      const context = await orca.host.call('workspace.readContext')
      if (keyOf(context) !== focused) {
        focused = keyOf(context)
        await Promise.all([show(null), showIssues([])])
      }
      const pr = await lookUp(context)
      // A lookup started since then knows better, and may be for another workspace.
      if (started !== latest) return
      await show(pr)
      const links = pr ? await findIssueLinks(pr) : []
      if (started === latest) await showIssues(links)
    } catch (error) {
      // What is shown stays: it still belongs to the focused branch.
      orca.log(reasonOf(error))
    }
  }

  /** A command that opens the page `find` gives, or shows the text it gives when there is none. */
  const register = (
    command: string,
    failure: string,
    find: (pr: PullRequest) => Promise<{ url: string } | string>
  ) =>
    orca.commands.register(command, async () => {
      try {
        const pr = shown ?? (await lookUp(await orca.host.call('workspace.readContext')))
        const found = pr ? await find(pr) : 'このブランチの PR はまだありません'
        if (typeof found === 'string') await orca.host.call('notifications.show', { title: found })
        else await openInBrowser(found.url)
      } catch (error) {
        await orca.host.call('notifications.show', { title: failure, body: reasonOf(error) })
      }
    })

  register('open', 'PR を開けませんでした', async (pr) => pr)
  for (let i = 0; i < ISSUE_ITEMS; i++) {
    register(`open-issue-${i + 1}`, 'Issue を開けませんでした', async (pr) => {
      const links = shownIssues[i] ? shownIssues : await findIssueLinks(pr)
      return links[i] ?? `この PR に関連する Issue は ${links.length} 件です`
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
