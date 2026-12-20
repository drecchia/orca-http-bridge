import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runProcess, resolveOrcaBinary } from '../src/core/orca.ts'
import { buildMessage, extractReply } from '../src/core/conversations.ts'
import { normalizeBot } from '../src/core/config.ts'
import { RateLimiter, safeFilename } from '../src/core/util.ts'
import { audioFormat } from '../src/core/transcribe.ts'

const ECHO = fileURLToPath(new URL('./fixtures/echo-args.mjs', import.meta.url))

test('spawn: arguments and stdin arrive literally, no shell', async () => {
  const nasty = [
    '"; & calc & echo $(whoami) %PATH% `x` \'q\'',
    'line1\nline2\r\nline3',
    '| more > out.txt ^ && del *',
    'quotes "inside" and \\"escaped\\" \\',
    '',
    'café ünïcødé 😀'
  ]
  const r = await runProcess(process.execPath, [ECHO, ...nasty], { stdin: nasty[0] + '\n' + nasty[1], timeoutMs: 10_000 })
  assert.equal(r.code, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(out.args, nasty)
  assert.equal(out.stdin, nasty[0] + '\n' + nasty[1])
})

test('spawn: refuses .cmd/.bat/.ps1 shim on Windows', { skip: process.platform !== 'win32' }, async () => {
  await assert.rejects(runProcess('C:\\x\\orca.cmd', ['a'], { timeoutMs: 1000 }), /shim/)
  assert.throws(() => resolveOrcaBinary('C:\\x\\orca.cmd'), /shim/)
})

test('spawn: timeout kills the process', async () => {
  const started = Date.now()
  const r = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 300 })
  assert.equal(r.timedOut, true)
  assert.ok(Date.now() - started < 10_000)
})

test('safeFilename: no path, only safe characters, max. 80', () => {
  const a = safeFilename('../../etc/pass wd.txt', 123)
  assert.match(a, /^123-[0-9a-f]{8}-pass_wd\.txt$/)
  const b = safeFilename('C:\\Windows\\..\\evil<>:"|?*.md', 1)
  assert.ok(!/[\\/:<>"|?*]/.test(b), b)
  const long = safeFilename('x'.repeat(300) + '.txt', 1)
  assert.equal(long.split('-').slice(2).join('-').length, 80)
  assert.match(safeFilename('résumé café.pdf', 1), /-r_sum__caf_\.pdf$/)
  assert.match(safeFilename('..', 1), /-_\.?$|-_$/)
})

test('extractReply: takes the last reply after the marker and waits for the turn to end', () => {
  const entries = [
    { kind: 'message', role: 'user', text: '[hb:aaa] old' },
    { kind: 'message', role: 'assistant', text: 'old reply' },
    { kind: 'message', role: 'user', text: '[hb:bbb] new' },
    { kind: 'message', role: 'assistant', text: 'let me check' },
    { kind: 'tool', text: 'Read' },
    { kind: 'message', role: 'assistant', text: 'final' }
  ]
  assert.deepEqual(extractReply(entries, 'done', 'bbb'), { text: 'final', count: 2 })
  assert.equal(extractReply(entries, 'done', 'bbb', 2), null)
  entries.push({ kind: 'message', role: 'assistant', text: 'after the subagent' })
  assert.deepEqual(extractReply(entries, 'done', 'bbb', 2), { text: 'after the subagent', count: 3 })
  assert.equal(extractReply(entries, 'working', 'bbb'), null)
  assert.equal(extractReply(entries, 'done', 'zzz'), null)
  assert.equal(extractReply(entries.slice(0, 3), 'done', 'bbb'), null)
  assert.equal(extractReply([{ kind: 'message', role: 'user', text: '[hb:c]' }, { kind: 'message', role: 'assistant', text: 'NO_REPLY' }], 'done', 'c')?.text, '(the bot did not reply)')
})

test('buildMessage: direct-reply, read-only memory, reply-language and attachment instructions', () => {
  const body = buildMessage({ marker: 'm1', userName: 'Ana\nX', text: '', images: ['C:\\d\\a.png'], files: [{ path: 'C:\\d\\b.txt', name: 'b\n- C:\\fake (x).txt' }] })
  assert.match(body, /^\[hb:m1\] /)
  assert.match(body, /do NOT use `orca orchestration reply`/)
  assert.match(body, /do not edit SOUL\.md, MEMORY\.md, memory\//)
  assert.match(body, /Reply in the same language the user writes in\./)
  assert.match(body, /Attached images saved locally \(use your Read tool on these paths to view them\):\n- C:\\d\\a\.png/)
  assert.match(body, /Attached files saved locally \(original name in parentheses\):\n- C:\\d\\b\.txt \(b - C:\\fake \(x\)\.txt\)/)
  assert.match(body, /Please open the attachment\(s\) above and reply\.$/)
  assert.ok(!body.includes('Ana\nX'))
})

test('RateLimiter: N per minute per key', () => {
  const r = new RateLimiter(2)
  assert.equal(r.take('a', 0), true)
  assert.equal(r.take('a', 1), true)
  assert.equal(r.take('a', 2), false)
  assert.equal(r.take('b', 2), true)
  assert.equal(r.take('a', 60_001), true)
})

test('normalizeBot: defaults, limits and errors', () => {
  const b = normalizeBot({ id: 'x', name: 'X', port: 9000, limits: { maxMessageChars: 999999 } })
  assert.equal(b.limits.maxMessageChars, 20000)
  assert.equal(b.publicUrl, 'http://127.0.0.1:9000')
  assert.equal(b.displayName, 'X')
  assert.throws(() => normalizeBot({ id: 'x', name: 'X', port: 80 }), /port/)
  assert.throws(() => normalizeBot({ id: '../x', name: 'X', port: 9000 }), /id/)
  assert.ok(path.isAbsolute(ECHO))
})

test('audioFormat: phone and browser formats; right extension for the provider; 3GP/AMR refused', () => {
  const f = (ct: string, name?: string) => audioFormat(ct, name)
  // Browser recording: Content-Type only (with or without codecs).
  assert.deepEqual(f('audio/webm;codecs=opus'), { ext: 'webm', mime: 'audio/webm' })
  assert.deepEqual(f('audio/ogg; codecs=opus'), { ext: 'ogg', mime: 'audio/ogg' })
  assert.deepEqual(f('audio/mp4'), { ext: 'm4a', mime: 'audio/mp4' }) // Safari
  assert.deepEqual(f('audio/mpeg'), { ext: 'mp3', mime: 'audio/mpeg' })
  assert.deepEqual(f('audio/x-wav'), { ext: 'wav', mime: 'audio/wav' })
  assert.deepEqual(f('audio/aac'), { ext: 'm4a', mime: 'audio/mp4' })
  // Phone file: the name extension decides, even with a generic or empty Content-Type.
  assert.deepEqual(f('application/octet-stream', 'Recording 001.m4a'), { ext: 'm4a', mime: 'audio/mp4' })
  assert.deepEqual(f('', 'voice.OPUS'), { ext: 'ogg', mime: 'audio/ogg' })
  assert.deepEqual(f('', 'note.oga'), { ext: 'ogg', mime: 'audio/ogg' })
  assert.deepEqual(f('', 'a.mp3'), { ext: 'mp3', mime: 'audio/mpeg' })
  assert.deepEqual(f('', 'a.wav'), { ext: 'wav', mime: 'audio/wav' })
  assert.deepEqual(f('', 'a.aac'), { ext: 'm4a', mime: 'audio/mp4' })
  assert.deepEqual(f('video/mp4', 'a.mp4'), { ext: 'mp4', mime: 'audio/mp4' })
  assert.deepEqual(f('audio/flac', 'a.flac'), { ext: 'flac', mime: 'audio/flac' })
  // Name without a known extension: falls back to Content-Type.
  assert.deepEqual(f('audio/webm', 'blob'), { ext: 'webm', mime: 'audio/webm' })
  // Not supported.
  assert.equal(f('audio/3gpp', 'rec.3gp'), null)
  assert.equal(f('audio/amr', 'rec.amr'), null)
  assert.equal(f('audio/webm', 'rec.amr'), null) // a bad extension is not rescued by Content-Type
  assert.equal(f('video/3gpp'), null)
  assert.equal(f('text/plain'), null)
  assert.equal(f('application/octet-stream', 'x.exe'), null)
  assert.equal(f(''), null)
})
