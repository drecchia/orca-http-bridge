// People and secret links of ONE bot (data/<botId>/users.json). Stores only the token's sha256.
import fs from 'node:fs'
import { newToken, randomId, readJson, sha256, writeJsonAtomic } from './util.ts'

export type User = { id: string; name: string; tokenHash: string; revoked: boolean; createdAt: string; revokedAt?: string }

export class UserStore {
  private file: string
  private users: User[] = []
  private mtime = -1

  constructor(file: string) {
    this.file = file
    this.reload()
  }

  // The admin CLI can change the file while the server runs: reload when the mtime changes.
  private reload(): void {
    let m = 0
    try {
      m = fs.statSync(this.file).mtimeMs
    } catch {
      m = 0
    }
    if (m === this.mtime) return
    this.mtime = m
    const data = readJson<{ users?: User[] }>(this.file, { users: [] })
    this.users = Array.isArray(data.users) ? data.users : []
  }

  private save(): void {
    writeJsonAtomic(this.file, { users: this.users })
    this.mtime = -1
  }

  list(): User[] {
    this.reload()
    return this.users.slice()
  }

  // Looks up by hash: the plain token is never compared, so no constant-time comparison is needed.
  findByToken(token: string): User | null {
    if (!token || token.length < 20 || token.length > 200) return null
    this.reload()
    const h = sha256(token)
    return this.users.find((u) => u.tokenHash === h && !u.revoked) ?? null
  }

  add(name: string): { user: User; token: string } {
    this.reload()
    const clean = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80)
    if (!clean) throw new Error('Empty name.')
    const token = newToken()
    const user: User = { id: randomId('u_', 6), name: clean, tokenHash: sha256(token), revoked: false, createdAt: new Date().toISOString() }
    this.users.push(user)
    this.save()
    return { user, token }
  }

  revoke(id: string): User {
    this.reload()
    const user = this.users.find((u) => u.id === id)
    if (!user) throw new Error(`Person not found: ${id}`)
    if (!user.revoked) {
      user.revoked = true
      user.revokedAt = new Date().toISOString()
      this.save()
    }
    return user
  }
}

export function linkFor(publicUrl: string, token: string): string {
  // The token is in the fragment (#): the browser does not send it to the server or to proxies/logs.
  return `${publicUrl.replace(/\/+$/, '')}/#t=${token}`
}
