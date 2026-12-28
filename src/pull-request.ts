import { execFile } from 'node:child_process'

export type PullRequest = {
  number: number
  url: string
  title: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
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

export const openInBrowser = (url: string): Promise<string> => run('open', [url])
