import { execFile } from 'node:child_process'

export type PullRequest = {
  number: number
  url: string
  title: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
}

export type Issue = {
  number: number
  url: string
  title: string
  state: 'OPEN' | 'CLOSED'
  stateReason: 'COMPLETED' | 'NOT_PLANNED' | 'DUPLICATE' | 'REOPENED' | null
}

/** Resolves with the command's output; rejects with what it said on stderr. */
const run = (file: string, args: string[], cwd?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { cwd, timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message))
      else resolve(stdout)
    })
  })

const view = async (cwd: string, ...args: string[]): Promise<PullRequest | null> => {
  const fields = 'number,url,title,state,isDraft'
  try {
    return JSON.parse(await run('gh', ['pr', 'view', ...args, '--json', fields], cwd))
  } catch (error) {
    if (String(error).includes('no pull requests found')) return null
    throw error
  }
}

/** The pull request of the branch checked out in `cwd`, or null when it has none. */
export async function findPullRequest(cwd: string, branch: string): Promise<PullRequest | null> {
  const pr = await view(cwd)
  if (pr) return pr
  // When a fork is the only remote, `gh pr view` looks there and misses the PR in the parent.
  const repo = await run('gh', ['repo', 'view', '--json', 'owner,parent'], cwd)
  const { owner, parent } = JSON.parse(repo)
  if (!parent) return null
  return view(cwd, `${owner.login}:${branch}`, '--repo', `${parent.owner.login}/${parent.name}`)
}

// `gh pr view --json` knows linked issues only since 2.72, and never their title or state.
const LINKED_ISSUES = `query ($url: URI!, $first: Int!) {
  resource(url: $url) {
    ... on PullRequest {
      closingIssuesReferences(first: $first) {
        totalCount
        nodes { number url title state stateReason }
      }
    }
  }
}`

/**
 * The issues GitHub links to a pull request, by "Closes #1" in its text or by hand: the `first`
 * ones, and how many there are in all.
 */
export async function findLinkedIssues(
  { url }: PullRequest,
  first: number
): Promise<{ totalCount: number; nodes: Issue[] }> {
  const { hostname } = new URL(url)
  const fields = ['-f', `url=${url}`, '-F', `first=${first}`, '-f', `query=${LINKED_ISSUES}`]
  const answer = await run('gh', ['api', 'graphql', '--hostname', hostname, ...fields])
  return JSON.parse(answer).data.resource.closingIssuesReferences
}

export const openInBrowser = (url: string): Promise<string> => run('open', [url])
