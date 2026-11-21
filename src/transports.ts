// SPDX-License-Identifier: LGPL-3.0-or-later
/** TLS-only IMAP reception and SMTP submission with conservative failure classification. */
import { setTimeout as delay } from 'node:timers/promises'
import type { ImapFlow } from 'imapflow'
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js'
import type { Account, Config } from './config.ts'
import type { MailRuntime } from './runtime.ts'
import { identity, mailIdentity } from './identity.ts'
import { MailError, type SendOutcome, type OutboundMessage } from './types.ts'
import { createImapConnection, createSmtpTransport } from './connections.ts'

/** Read a current secret without exposing it to task or transport logs. */
export type ResolveSecret = (ref: string) => Promise<string>

/** Discover every selectable folder and reconcile their cursors on one connection per account. */
export class ImapReceiver {
  private readonly controller = new AbortController()
  private readonly clients = new Set<ImapFlow>()
  private readonly active: Promise<void>[] = []
  private initialFolders: Set<string> | undefined
  constructor(private readonly account: Account, private readonly config: Config, private readonly runtime: MailRuntime, private readonly secret: ResolveSecret) {}
  /** Start supervised connections. Ready/blocked state is available through runtime status. */
  start(): void {
    if (this.account.receive?.protocol === 'imap' && !this.active.length) this.active.push(this.watch())
  }
  private async watch(): Promise<void> {
    const receive = this.account.receive
    if (receive?.protocol !== 'imap') return
    const signal = this.controller.signal
    const healthKey = this.account.id
    while (!signal.aborted) {
      let client: ImapFlow | undefined
      try {
        const password = await this.secret(receive.auth.credentialRef)
        signal.throwIfAborted()
        client = createImapConnection(receive, password, this.config.runtime.connectionTimeoutMs,
          Math.max(this.config.runtime.connectionTimeoutMs, receive.rescanIntervalMs * 2))
        this.clients.add(client)
        const current = client
        let wake: (() => void) | undefined
        let disconnected = false
        current.on('error', () => { disconnected = true; wake?.() })
        current.on('close', () => { disconnected = true; wake?.() })
        current.on('exists', () => wake?.())
        await current.connect()
        while (!signal.aborted && !disconnected) {
          // LIST includes siblings of INBOX and all hierarchy levels, including unsubscribed folders.
          const folders = (await current.list({ listOnly: true })).filter(folder => !folder.flags.has('\\Noselect') && !folder.flags.has('\\NonExistent'))
          this.initialFolders ??= new Set(folders.map(folder => folder.path))
          const paths = new Set(folders.map(folder => folder.path))
          const prefix = `${this.account.id}:`
          for (const key of this.runtime.health.keys()) {
            if (key.startsWith(prefix) && !paths.has(key.slice(prefix.length))) this.runtime.health.delete(key)
          }
          // Retain legacy folder preferences as ordering hints, without restricting discovery.
          const preferred = new Set(receive.folders)
          folders.sort((a, b) => Number(preferred.has(b.path)) - Number(preferred.has(a.path)))
          for (const folder of folders) {
            signal.throwIfAborted()
            if (disconnected) break
            const folderHealth = `${this.account.id}:${folder.path}`
            try {
              await this.scan(current, folder.path)
              this.runtime.health.set(folderHealth, 'healthy')
            } catch (error) {
              if (signal.aborted || disconnected) throw error
              this.runtime.health.set(folderHealth, error instanceof MailError ? error.code : 'imap-folder-scan-failed')
            }
          }
          this.runtime.health.set(healthKey, 'healthy')
          await new Promise<void>(resolve => {
            const finish = (): void => { clearTimeout(timer); signal.removeEventListener('abort', finish); wake = undefined; resolve() }
            const timer = setTimeout(finish, receive.rescanIntervalMs)
            wake = finish
            signal.addEventListener('abort', finish, { once: true })
            if (signal.aborted || disconnected) finish()
          })
        }
      } catch (error) {
        if (!signal.aborted) this.runtime.health.set(healthKey, error instanceof MailError ? error.code : 'imap-connection-failed')
      } finally {
        if (client) { client.close(); this.clients.delete(client) }
      }
      if (!signal.aborted) {
        try { await delay(this.config.runtime.retryDelayMs, undefined, { signal }) } catch (error) { if (!signal.aborted) throw error }
      }
    }
  }
  /** Scan one folder without changing flags; only admitted messages advance its durable cursor. */
  private async scan(client: ImapFlow, folder: string): Promise<void> {
    const receive = this.account.receive
    if (receive?.protocol !== 'imap') return
    const signal = this.controller.signal
    const mailbox = await client.mailboxOpen(folder, { readOnly: true })
    const validity = mailbox.uidValidity.toString()
    const key = identity(this.account.id, folder)
    let cursor = this.runtime.cursor(key)
    if (cursor && cursor.kind !== 'imap') throw new MailError('mailbox-cursor-protocol-mismatch')
    if (cursor && cursor.uidValidity !== validity) throw new MailError('uidvalidity-changed-review-required')
    if (!cursor) {
      let high = 0
      // A folder created while running may already contain the message that caused its creation.
      if (receive.initialSync === 'new-only' && this.initialFolders?.has(folder)) {
        if (!mailbox.uidNext) throw new MailError('uidnext-unavailable')
        high = mailbox.uidNext - 1
      }
      cursor = { kind: 'imap', uidValidity: validity, high }
      await this.runtime.checkpoint(key, cursor)
    }
    const high = cursor.high
    const uids = await client.search({ uid: `${high + 1}:*` }, { uid: true })
    for (const uid of (uids || []).filter(uid => uid > high).sort((a, b) => a - b)) {
      signal.throwIfAborted()
      const meta = await client.fetchOne(uid, { size: true, internalDate: true }, { uid: true })
      if (!meta) continue
      let raw = Buffer.alloc(0)
      let tooLarge = (meta.size ?? 0) > this.config.runtime.maxMessageBytes
      if (!tooLarge) {
        const download = await client.download(uid, undefined, { uid: true, maxBytes: this.config.runtime.maxMessageBytes + 1 })
        if (!download.content) throw new MailError('message-content-unavailable', true)
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of download.content) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > this.config.runtime.maxMessageBytes) { tooLarge = true; download.content.destroy(); break }
          chunks.push(bytes)
        }
        if (!tooLarge) raw = Buffer.concat(chunks)
      }
      if (!(meta.internalDate instanceof Date)) throw new MailError('receive-time-unavailable')
      await this.runtime.admit({ id: mailIdentity(this.account.id, folder, validity, uid), account: this.account.id,
        receivedAt: meta.internalDate.getTime(), raw, tooLarge })
      await this.runtime.checkpoint(key, { kind: 'imap', uidValidity: validity, high: uid })
    }
  }
  /** Abort timers and socket work, then await the supervised account loop. */
  async close(): Promise<void> { this.controller.abort(); for (const client of this.clients) client.close(); await Promise.all(this.active) }
}

/** Open a fresh bounded SMTP attempt; no background pool can resubmit after cancellation. */
export function smtpSender(config: Config, secret: ResolveSecret): (message: OutboundMessage, signal: AbortSignal) => Promise<SendOutcome> {
  return async (message, signal) => {
    const account = config.accounts.find(a => a.id === message.account)
    const send = account?.send
    if (!account || !send) return { state: 'failed', retryable: false, reason: 'send-account-missing' }
    let password: string
    try { password = await secret(send.auth.credentialRef) } catch (error) {
      return { state: 'failed', retryable: false, reason: error instanceof MailError ? error.code : 'credential-unavailable' }
    }
    if (signal.aborted) return { state: 'failed', retryable: true, reason: 'submission-not-started' }
    const transport = createSmtpTransport(send, password, config.runtime.connectionTimeoutMs)
    const abort = (): void => transport.close()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const info: SMTPTransport.SentMessageInfo = await transport.sendMail({ from: account.address, to: message.to,
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        subject: message.subject, text: message.text, ...(message.html ? { html: message.html } : {}), messageId: message.messageId,
        ...(message.inReplyTo ? { inReplyTo: message.inReplyTo, references: message.references } : {}),
        headers: { 'Auto-Submitted': 'auto-replied', 'X-DSH-Mail-Task': message.taskId },
        disableFileAccess: true, disableUrlAccess: true,
      })
      return info.accepted.length === 1 ? { state: 'accepted' } : { state: 'failed', retryable: false, reason: 'recipient-rejected' }
    } catch (error) {
      // SMTP's explicit rejection and failures before DATA are safe to classify.
      // A socket failure after DATA may have lost only the server's final acknowledgement.
      const smtp = error as { code?: string; command?: string; responseCode?: number }
      if (smtp.responseCode && smtp.responseCode >= 400 && smtp.responseCode <= 599) return { state: 'failed', retryable: smtp.responseCode < 500, reason: 'smtp-rejected' }
      if (smtp.code === 'EAUTH') return { state: 'failed', retryable: false, reason: 'smtp-authentication-failed' }
      if (smtp.code === 'EDNS' || smtp.command && /^(EHLO|HELO|AUTH|MAIL FROM|RCPT TO)/.test(smtp.command)) return { state: 'failed', retryable: true, reason: 'smtp-before-submission' }
      return { state: 'unknown', reason: 'smtp-acknowledgement-unknown' }
    } finally { signal.removeEventListener('abort', abort); transport.close() }
  }
}
