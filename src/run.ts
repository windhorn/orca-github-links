import { execFile } from 'node:child_process'

/** Resolves with the command's output; rejects with what it said on stderr. */
export const run = (file: string, args: string[], cwd?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { cwd, timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message))
      else resolve(stdout)
    })
  })

export const openInBrowser = (urls: string[]): Promise<string> => run('open', urls)
