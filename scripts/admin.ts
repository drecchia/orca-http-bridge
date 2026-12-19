// CLI do dono (modo avulso): gera, lista e revoga links secretos de UM bot.
//   node scripts/admin.ts add <nome> [--bot <id>] [--config settings.json]
//   node scripts/admin.ts list [--bot <id>]
//   node scripts/admin.ts revoke <userId> [--bot <id>]
// No plugin do Orca isso fica no painel do bot.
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
    if (!name) throw new Error('Uso: add <nome> [--bot <id>]')
    const { user, token } = users.add(name)
    console.log(`Pessoa ${user.name} (${user.id}) criada no bot ${bot.cfg.id}.`)
    console.log('Link (mostrado só agora; guarde e mande só para essa pessoa):')
    console.log(linkFor(bot.cfg.publicUrl, token))
  } else if (cmd === 'list') {
    for (const u of users.list()) console.log(`${u.id}\t${u.revoked ? 'REVOGADO' : 'ativo'}\t${u.createdAt}\t${u.name}`)
  } else if (cmd === 'revoke') {
    if (!arg) throw new Error('Uso: revoke <userId> [--bot <id>]')
    const u = users.revoke(arg)
    console.log(`Link de ${u.name} (${u.id}) revogado no bot ${bot.cfg.id}.`)
  } else {
    console.log(`Uso: node ${path.join('scripts', 'admin.ts')} add <nome> | list | revoke <userId>  [--bot <id>] [--config settings.json]`)
    process.exitCode = 1
  }
}

try {
  main()
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
}
