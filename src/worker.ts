import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { findPullRequest, openInBrowser, type PullRequest } from './pull-request'

type Context = HostResult<'workspace.readContext'>

/** Orca reports no event for a PR opened or merged in its own dialog, a terminal or the browser. */
const REFRESH_MS = 60_000

const stateOf = ({ state, isDraft }: PullRequest) => {
  if (state === 'MERGED') return { tone: 'accent', label: 'マージ済み' } as const
  if (state === 'CLOSED') return { tone: 'danger', label: 'クローズ' } as const
  if (isDraft) return { tone: 'neutral', label: 'ドラフト' } as const
  return { tone: 'success', label: 'オープン' } as const
}

const keyOf = (context: Context) => JSON.stringify([context?.workspaceId, context?.branch])
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export default function activate(orca: OrcaWorkerApi): void {
  let focused: string | undefined
  let shown: PullRequest | null = null
  let latest = 0

  const show = async (pr: PullRequest | null) => {
    shown = pr
    if (!pr) {
      await orca.host.call('statusBar.update', { id: 'pr', visible: false })
      return
    }
    const { tone, label } = stateOf(pr)
    await orca.host.call('statusBar.update', {
      id: 'pr',
      visible: true,
      icon: 'branch',
      text: `PR #${pr.number}`,
      tone,
      // Orca refuses a tooltip over 256 characters, and a PR title alone can have that many.
      tooltip: `GitHub で開く（${label}）: ${pr.title}`.slice(0, 256)
    })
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
        await show(null)
      }
      const pr = await lookUp(context)
      // A lookup started since then knows better, and may be for another workspace.
      if (started === latest) await show(pr)
    } catch (error) {
      // What is shown stays: it still belongs to the focused branch.
      orca.log(reasonOf(error))
    }
  }

  orca.commands.register('open', async () => {
    try {
      const pr = shown ?? (await lookUp(await orca.host.call('workspace.readContext')))
      if (pr) await openInBrowser(pr.url)
      else await orca.host.call('notifications.show', { title: 'このブランチの PR はまだありません' })
    } catch (error) {
      await orca.host.call('notifications.show', {
        title: 'PR を開けませんでした',
        body: reasonOf(error)
      })
    }
  })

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
