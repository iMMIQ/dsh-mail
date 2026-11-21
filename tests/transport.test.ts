// SPDX-License-Identifier: LGPL-3.0-or-later
import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { simpleParser } from 'mailparser'
import { MailRuntime } from '../src/runtime.ts'
import { identity } from '../src/identity.ts'
import { ImapReceiver, smtpSender } from '../src/transports.ts'
import { verifySender } from '../src/auth.ts'
import { parseMail } from '../src/mail.ts'
import { outboundMessage } from '../src/outbound.ts'
import { fixture, message } from './helpers.ts'
import { imapServer, mailServers, smtpServer, waitFor } from './network.ts'

test('real TLS IMAP reception executes and submits a threaded SMTP result', async () => {
  await using t = new AsyncDisposableStack()
  const servers = await mailServers(t)
  const f = await fixture(t)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: servers.imapPort, ca: servers.ca, auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' }, rescanIntervalMs: 30 })
  Object.assign(account.send!, { host: '127.0.0.1', port: servers.smtpPort, ca: servers.ca, auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
  const secret = async (): Promise<string> => 'testpass'
  const runtime = new MailRuntime(f.config, f.spool, { ...f.deps, verify: (raw, mail, policy, signal) => verifySender(raw, mail, policy, signal, 1_000), send: smtpSender(f.config, secret) })
  await runtime.initialize()
  const receiver = new ImapReceiver(account, f.config, runtime, secret)
  f.cleanup.defer(() => runtime.close())
  f.cleanup.defer(() => receiver.close())
  servers.imap.appendMessage('INBOX', [], new Date(), message('[DSH] historical').toString())
  receiver.start()
  await waitFor(() => [...runtime.health.values()].includes('healthy'), () => JSON.stringify(runtime.status()))
  assert.equal(f.store.inbox().length, 0)
  const key = identity(account.id, 'INBOX')
  const baseline = runtime.cursor(key)
  assert.ok(baseline?.kind === 'imap')
  assert.equal(baseline.high, 1)
  servers.imap.appendMessage('INBOX', [], new Date(), message().toString())
  await waitFor(() => { const cursor = runtime.cursor(key); return f.store.inbox().length === 1 && cursor?.kind === 'imap' && cursor.high === 2 }, () => JSON.stringify(runtime.status()))
  assert.equal(f.store.inbox()[0]!.id, identity(account.id, 'INBOX', baseline.uidValidity, 2))
  await runtime.tick(); await runtime.whenSettled(); await runtime.tick()
  assert.equal(f.executed.length, 1)
  assert.equal(servers.received.length, 1)
  const mime = await simpleParser(servers.received[0]!)
  assert.equal(typeof mime.html, 'string')
  assert.match(String(mime.html), /任务执行报告/)
  assert.ok(mime.headerLines.some(header => header.key === 'content-type' && header.line.includes('multipart/alternative')))
  const response = await parseMail(servers.received[0]!, f.config.runtime)
  assert.equal(response.to[0], 'owner@example.com')
  assert.match(response.body, /Status: succeeded/)
  assert.equal(response.references[0], '<fixture@example.com>')
  assert.ok(response.headers.some(h => h.key === 'auto-submitted' && h.line.includes('auto-replied')))
  assert.equal(f.store.records()[0]?.outbox.state, 'accepted')
})

for (const behavior of ['reject', 'drop'] as const) {
  test(`real SMTP ${behavior} preserves rejection versus unknown submission`, async () => {
    await using t = new AsyncDisposableStack()
    const servers = await smtpServer(t, behavior)
    const f = await fixture(t)
    await f.runtime.admit(f.delivery()); await f.finish()
    Object.assign(f.config.accounts[0]!.send!, { host: '127.0.0.1', port: servers.smtpPort, ca: servers.ca, auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
    const task = f.store.records()[0]!
    const outcome = await smtpSender(f.config, async () => 'testpass')(outboundMessage(task, task.outbox, f.config), new AbortController().signal)
    assert.equal(servers.received.length, 1)
    assert.equal(outcome.state, behavior === 'reject' ? 'failed' : 'unknown')
    if (outcome.state === 'failed') assert.equal(outcome.retryable, true)
  })
}

test('an untrusted TLS certificate fails before IMAP can admit messages', async () => {
  await using t = new AsyncDisposableStack()
  const servers = await imapServer(t)
  const f = await fixture(t)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: servers.imapPort, rescanIntervalMs: 30 })
  const receiver = new ImapReceiver(account, f.config, f.runtime, async () => 'testpass')
  f.cleanup.defer(() => receiver.close())
  receiver.start()
  await waitFor(() => [...f.runtime.health.values()].includes('imap-connection-failed'), () => 'TLS certificate rejection')
  assert.equal(f.store.inbox().length, 0)
})


test('an IMAP receiver resumes its typed cursor without admitting historical UIDs again', async () => {
  await using resources = new AsyncDisposableStack()
  const server = await imapServer(resources)
  const f = await fixture(resources)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: server.imapPort, ca: server.ca, initialSync: 'all', rescanIntervalMs: 30,
    auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
  const key = identity(account.id, 'INBOX')
  const start = (): ImapReceiver => {
    const receiver = new ImapReceiver(account, f.config, f.runtime, async () => 'testpass')
    f.cleanup.defer(() => receiver.close()); receiver.start(); return receiver
  }
  server.imap.appendMessage('INBOX', [], new Date(), f.delivery(1).raw.toString())
  const first = start()
  await waitFor(() => { const cursor = f.runtime.cursor(key); return f.store.inbox().length === 1 && cursor?.kind === 'imap' && cursor.high === 1 }, () => 'first IMAP UID committed')
  await first.close()
  const baseline = f.runtime.cursor(key)
  assert.ok(baseline?.kind === 'imap')
  server.imap.appendMessage('INBOX', [], new Date(), f.delivery(2).raw.toString())
  start()
  await waitFor(() => { const cursor = f.runtime.cursor(key); return f.store.inbox().length === 2 && cursor?.kind === 'imap' && cursor.high === 2 }, () => 'next IMAP UID committed after restart')
  assert.deepEqual(f.store.inbox().map(record => record.id), [identity(account.id, 'INBOX', baseline.uidValidity, 1), identity(account.id, 'INBOX', baseline.uidValidity, 2)])
})

test('an IMAP receiver refuses a POP3 cursor without overwriting it or admitting mail', async () => {
  await using resources = new AsyncDisposableStack()
  const server = await imapServer(resources)
  const f = await fixture(resources)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: server.imapPort, ca: server.ca, initialSync: 'all', rescanIntervalMs: 30,
    auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
  const key = identity(account.id, 'INBOX')
  await f.runtime.checkpoint(key, { kind: 'pop3', seen: ['retained-message'] })
  server.imap.appendMessage('INBOX', [], new Date(), message().toString())
  const receiver = new ImapReceiver(account, f.config, f.runtime, async () => 'testpass')
  f.cleanup.defer(() => receiver.close()); receiver.start()
  await waitFor(() => f.runtime.health.get('work:INBOX') === 'mailbox-cursor-protocol-mismatch', () => 'IMAP cursor mismatch reported')
  assert.deepEqual(f.runtime.cursor(key), { kind: 'pop3', seen: ['retained-message'] })
  assert.equal(f.store.inbox().length, 0)
})

test('IMAP discovers sibling and nested folders without configuration on a single connection', async () => {
  await using resources = new AsyncDisposableStack()
  const server = await imapServer(resources)
  const folders = ['DSH', '分类/项目/任务', ...Array.from({ length: 9 }, (_, i) => `Archive/${i}`)]
  // The fixture stores mailbox names in modified UTF-7; the receiver sees decoded Unicode paths.
  const nestedStoragePath = '&UgZ8ew-/&mHl27g-/&TvtSoQ-'
  server.imap.createMailbox('&UgZ8ew-', { flags: ['\\Noselect'] })
  for (const folder of folders) server.imap.createMailbox(folder === '分类/项目/任务' ? nestedStoragePath : folder)
  const f = await fixture(resources)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: server.imapPort, ca: server.ca, rescanIntervalMs: 30,
    auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
  f.config.runtime.maxImapConnections = 1
  server.imap.appendMessage('DSH', [], new Date(), f.delivery(1).raw.toString())
  server.imap.appendMessage(nestedStoragePath, [], new Date(), f.delivery(2).raw.toString())
  const receiver = new ImapReceiver(account, f.config, f.runtime, async () => 'testpass')
  f.cleanup.defer(() => receiver.close()); receiver.start()
  await waitFor(() => folders.every(folder => f.runtime.health.get(`work:${folder}`) === 'healthy'), () => JSON.stringify(f.runtime.status()))
  assert.equal(f.store.inbox().length, 0, 'new-only skips historical mail in every initial folder')
  assert.equal(f.runtime.cursor(identity(account.id, '分类')), undefined, 'non-selectable parents are not opened')
  server.imap.appendMessage(nestedStoragePath, ['\\Seen'], new Date(), f.delivery(3).raw.toString())
  await waitFor(() => f.store.inbox().length === 1, () => 'new mail in nested folder')
  await f.finish()
  assert.equal(f.executed.length, 1, 'classification and read status do not prevent execution')
  assert.equal(server.imap.connections.size, 1, 'folder count does not increase connection count')
})

test('IMAP discovers a populated folder created while running and retains cursors across restart', async () => {
  await using resources = new AsyncDisposableStack()
  const server = await imapServer(resources)
  const f = await fixture(resources)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: server.imapPort, ca: server.ca, rescanIntervalMs: 30,
    auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
  const start = (): ImapReceiver => {
    const receiver = new ImapReceiver(account, f.config, f.runtime, async () => 'testpass')
    f.cleanup.defer(() => receiver.close()); receiver.start(); return receiver
  }
  const first = start()
  await waitFor(() => f.runtime.health.get(account.id) === 'healthy', () => 'initial discovery complete')
  server.imap.createMailbox('New/Tasks')
  server.imap.appendMessage('New/Tasks', [], new Date(), f.delivery(1).raw.toString())
  await waitFor(() => { const cursor = f.runtime.cursor(identity(account.id, 'New/Tasks')); return f.store.inbox().length === 1 && cursor?.kind === 'imap' && cursor.high === 1 }, () => 'first mail in a newly created folder')
  await first.close()
  server.imap.appendMessage('New/Tasks', [], new Date(), f.delivery(2).raw.toString())
  const second = start()
  await waitFor(() => { const cursor = f.runtime.cursor(identity(account.id, 'New/Tasks')); return f.store.inbox().length === 2 && cursor?.kind === 'imap' && cursor.high === 2 }, () => 'resume nested folder cursor')
  await second.close()
  assert.equal(new Set(f.store.inbox().map(record => record.id)).size, 2)
})

test('IMAP scans historical classified mail with all and deduplicates copies across folders', async () => {
  await using resources = new AsyncDisposableStack()
  const server = await imapServer(resources)
  server.imap.createMailbox('DSH')
  const f = await fixture(resources)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: server.imapPort, ca: server.ca, initialSync: 'all', rescanIntervalMs: 30,
    auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
  const raw = f.delivery(1).raw.toString()
  server.imap.appendMessage('INBOX', [], new Date(), raw)
  server.imap.appendMessage('DSH', [], new Date(), raw)
  const receiver = new ImapReceiver(account, f.config, f.runtime, async () => 'testpass')
  f.cleanup.defer(() => receiver.close()); receiver.start()
  await waitFor(() => f.store.inbox().length === 2, () => 'both copies admitted')
  await f.finish()
  assert.equal(f.executed.length, 1)
  assert.equal(f.store.inbox().filter(record => record.reason === 'duplicate-message').length, 1)
})

test('a changed folder UIDVALIDITY blocks only that folder and deleted folder health is removed', async () => {
  await using resources = new AsyncDisposableStack()
  const server = await imapServer(resources)
  server.imap.createMailbox('DSH')
  const f = await fixture(resources)
  const account = f.config.accounts[0]!
  Object.assign(account.receive!, { host: '127.0.0.1', port: server.imapPort, ca: server.ca, rescanIntervalMs: 30,
    auth: { user: 'testuser', credentialRef: 'MAIL_PASSWORD' } })
  const receiver = new ImapReceiver(account, f.config, f.runtime, async () => 'testpass')
  f.cleanup.defer(() => receiver.close()); receiver.start()
  await waitFor(() => f.runtime.health.get('work:DSH') === 'healthy', () => 'DSH baseline established')
  const key = identity(account.id, 'DSH')
  const original = f.runtime.cursor(key)
  server.imap.deleteMailbox('DSH'); server.imap.createMailbox('DSH')
  server.imap.appendMessage('DSH', [], new Date(), f.delivery(1).raw.toString())
  server.imap.appendMessage('INBOX', [], new Date(), f.delivery(2).raw.toString())
  await waitFor(() => f.runtime.health.get('work:DSH') === 'uidvalidity-changed-review-required' && f.store.inbox().length === 1, () => JSON.stringify(f.runtime.status()))
  assert.deepEqual(f.runtime.cursor(key), original)
  server.imap.deleteMailbox('DSH')
  await waitFor(() => !f.runtime.health.has('work:DSH'), () => 'removed folder health cleared')
  assert.deepEqual(f.runtime.cursor(key), original, 'deleting a folder does not erase durable state')
})
