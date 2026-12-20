// Owner CLI (standalone mode): creates, lists and revokes secret links of ONE bot.
//   node scripts/admin.ts add <name> [--bot <id>] [--config settings.json]
//   node scripts/admin.ts list [--bot <id>]
//   node scripts/admin.ts revoke <userId> [--bot <id>]
// In the Orca plugin this lives in the bot panel.
import path from 'node:path'
import { argValue, loadStandaloneSettings, pickBot } from '../src/standalone.ts'
import { paths } from '../src/core/server.ts'
import { linkFor, UserStore } from '../src/core/users.ts'

function main(): void {
  const args = process.argv.slice(2)
  const flags = new Set(['--bot', '--config'])
  const positional = args.filter((a, i) => !flags.has(a) && !flags.has(args[i - 1]))
  const [cmd, arg] = positional
  const settings = loadStandaloneSettings(argValue(args, '--config') ?? 'settings.json')
  const bot = pickBot(settings, argValue(args, '--bot'))
  const users = new UserStore(paths(bot.dataDir).users)
  if (cmd === 'add') {
    const name = positional.slice(1).join(' ')
    if (!name) throw new Error('Usage: add <name> [--bot <id>]')
    const { user, token } = users.add(name)
    console.log(`Person ${user.name} (${user.id}) created in bot ${bot.cfg.id}.`)
    console.log('Link (shown only now; keep it and send it only to this person):')
    console.log(linkFor(bot.cfg.publicUrl, token))
  } else if (cmd === 'list') {
    for (const u of users.list()) console.log(`${u.id}\t${u.revoked ? 'REVOKED' : 'active'}\t${u.createdAt}\t${u.name}`)
  } else if (cmd === 'revoke') {
    if (!arg) throw new Error('Usage: revoke <userId> [--bot <id>]')
    const u = users.revoke(arg)
    console.log(`Link of ${u.name} (${u.id}) revoked in bot ${bot.cfg.id}.`)
  } else {
    console.log(`Usage: node ${path.join('scripts', 'admin.ts')} add <name> | list | revoke <userId>  [--bot <id>] [--config settings.json]`)
    process.exitCode = 1
  }
}

try {
  main()
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
}
