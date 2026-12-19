// Devolve os argumentos e o stdin recebidos, em JSON. Usado para provar que nada passa por shell.
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => (input += c))
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ args: process.argv.slice(2), stdin: input })))
