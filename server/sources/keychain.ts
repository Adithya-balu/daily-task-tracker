import { execFile, spawn } from 'node:child_process'
import type { SecretStore } from './types'

/**
 * Source tokens in the macOS login Keychain, as generic passwords under service "daily-focus".
 * Nothing secret is written to data/ or put in an environment variable, so agent sessions (which
 * can read files) never see it.
 *
 * Saving sends the token to `security` on stdin (its interactive mode) rather than as an argument,
 * where any process on the machine could read it from the process list.
 */
export const KEYCHAIN_SERVICE = 'daily-focus'

/** Tokens and account names go into a `security` command line, so only plain characters are allowed. */
const SAFE = /^[A-Za-z0-9._:-]{1,200}$/

function assertSafe(what: string, value: string) {
  if (!SAFE.test(value)) throw new Error(`${what} has characters the Keychain helper can't store`)
}

function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('/usr/bin/security', args, { timeout: 10_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, stdout, stderr })
    })
  })
}

function runWithStdin(input: string): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d) => (stderr += String(d)))
    child.on('error', (err) => resolve({ code: 1, stderr: err.message }))
    child.on('close', (code) => resolve({ code: code ?? 1, stderr }))
    child.stdin.end(input)
  })
}

export function macKeychain(service = KEYCHAIN_SERVICE): SecretStore {
  assertSafe('Service', service)
  return {
    async get(account) {
      assertSafe('Account', account)
      const { code, stdout } = await run(['find-generic-password', '-s', service, '-a', account, '-w'])
      return code === 0 ? stdout.replace(/\n$/, '') : null
    },
    async set(account, secret) {
      assertSafe('Account', account)
      assertSafe('Token', secret)
      // -U updates an existing item instead of failing.
      const { code, stderr } = await runWithStdin(
        `add-generic-password -U -s ${service} -a ${account} -l "Daily Focus source token" -w ${secret}\n`,
      )
      if (code !== 0 || /error|fail/i.test(stderr)) throw new Error(`Couldn't save the token in the Keychain: ${stderr.trim() || code}`)
    },
    async delete(account) {
      assertSafe('Account', account)
      await run(['delete-generic-password', '-s', service, '-a', account])
    },
  }
}

/** For tests, and for platforms without a Keychain. */
export function memorySecrets(): SecretStore & { all(): Map<string, string> } {
  const map = new Map<string, string>()
  return {
    get: async (account) => map.get(account) ?? null,
    set: async (account, secret) => {
      map.set(account, secret)
    },
    delete: async (account) => {
      map.delete(account)
    },
    all: () => map,
  }
}
