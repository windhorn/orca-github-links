import type { PullRequest } from './pull-request'
import { run } from './run'

export type Issue = {
  number: number
  url: string
  title: string
  /** Null when GitHub could not be asked. */
  state: 'OPEN' | 'CLOSED' | null
  /** Without a reason, GitHub says null and `gh issue view` says ''. */
  stateReason: 'COMPLETED' | 'NOT_PLANNED' | 'DUPLICATE' | 'REOPENED' | '' | null
}

/** A GitHub issue as Orca knows it, which can be by its number alone. */
export type IssueLink = { number: number; url?: string; title?: string }

/** The GitHub issues linked to a workspace in Orca: its API for plugins has no links, its CLI does. */
export async function findIssueLinks(path: string): Promise<IssueLink[]> {
  const args = ['reference', 'list', '--worktree', `path:${path}`, '--json']
  const links: (IssueLink & { provider: string; type: string })[] = JSON.parse(
    await run('orca', args)
  ).result.references
  return links.filter(({ provider, type }) => provider === 'github' && type === 'issue')
}

/** What GitHub says about a linked issue; a number alone means the repository in `cwd`. */
export async function findIssue(cwd: string, { number, url }: IssueLink): Promise<Issue> {
  const fields = 'number,url,title,state,stateReason'
  return JSON.parse(await run('gh', ['issue', 'view', url ?? `${number}`, '--json', fields], cwd))
}

// `gh pr view --json` knows linked issues only since 2.72, and never their title or state.
const LINKED_ISSUES = `query ($url: URI!) {
  resource(url: $url) {
    ... on PullRequest {
      closingIssuesReferences(first: 100) {
        nodes { number url title state stateReason }
      }
    }
  }
}`

/** The issues GitHub links to a pull request, by "Closes #1" in its text or by hand. */
export async function findPullRequestIssues({ url }: PullRequest): Promise<Issue[]> {
  const { hostname } = new URL(url)
  const fields = ['-f', `url=${url}`, '-f', `query=${LINKED_ISSUES}`]
  const answer = await run('gh', ['api', 'graphql', '--hostname', hostname, ...fields])
  return JSON.parse(answer).data.resource.closingIssuesReferences.nodes
}
