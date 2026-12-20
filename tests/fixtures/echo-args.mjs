// Returns the received arguments and stdin as JSON. Used to prove nothing goes through a shell.
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => (input += c))
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ args: process.argv.slice(2), stdin: input })))
