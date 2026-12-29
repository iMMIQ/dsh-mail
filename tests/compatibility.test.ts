// SPDX-License-Identifier: LGPL-3.0-or-later
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'bun:test'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { z } from 'zod'
import remote, { TYPERT_REMOTE } from '../src/remote.ts'
import { TYPERT } from '../src/typert.ts'

test('DSH admits the 0.4 generation and rejects older and next-minor hosts', async () => {
  const manifest = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')))
  for (const version of ['0.4.0-alpha.1', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.9']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
  }
  for (const version of ['0.2.2-alpha.2', '0.2.2-rc.1', '0.3.0-alpha.1', '0.3.0-rc.5', '0.3.9', '0.5.0-alpha.1', '0.5.0', '1.0.0']) assert.ok(evaluatePluginCompatibility(manifest, {}, version), version)
})

test('the DSH registry admits both UI endpoints with strict parameter and result validation', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(TypertRegistry)
    ctx.effect(() => ctx.typert.register(TYPERT))
    ctx.effect(() => ctx.typert.remotes.register(remote))
    const check = ctx.typert.remotes.get('mailAutomation/checkConnection')!
    assert.ok(check)
    assert.equal(ctx.typert.local.get('mailAutomation/checkConnection')?.id, check.id)
    const input = TYPERT_REMOTE.methods['mailAutomation/checkConnection']!.input({ strict: true }).create()
    assert.deepEqual(input.parse({ accountId: 'mail-1' }), { accountId: 'mail-1' })
    assert.throws(() => input.parse({ accountId: 'mail-1', extra: true }))
    const parameter = check.parameters[0]!.codec
    assert.equal(parameter.mode, 'strict')
    if (parameter.mode !== 'strict') throw new Error('Expected strict account validation')
    assert.equal(parameter.create().parse('mail-1'), 'mail-1')
    assert.throws(() => parameter.create().parse('../other'))
    const status = ctx.typert.local.get('mailAutomation/getStatus')!.result
    if (status.mode !== 'strict') throw new Error('Expected strict status validation')
    assert.deepEqual(status.create().parse({ phase: 'paused', health: {} }), { phase: 'paused', health: {} })
    assert.throws(() => status.create().parse({ phase: 'unknown', health: {} }))
    const result = check.result
    if (result.mode !== 'strict') throw new Error('Expected strict connection result validation')
    assert.throws(() => result.create().parse({ imap: 'ok', smtp: 'password' }))
    const pop3 = { imap: 'absent', smtp: 'ok', pop3: 'failed' }
    assert.deepEqual(result.create().parse(pop3), pop3)
  } finally { await ctx.fiber.dispose() }
})

test('the DSH 0.4 client gateway mounts mailAutomation under remote:mailAutomation and routes RPC calls', async () => {
  const ctx = new Context()
  const calls: { prefix: string; endpoint: string; body: unknown }[] = []
  try {
    await ctx.plugin(TypertRegistry)
    ctx.provide('connection', {
      interactions: 'none',
      isLoopback: true,
      generation: { getSnapshot: () => undefined },
      openWebSocket: () => { throw new Error('Unexpected websocket open') },
      start: () => ({ stop() {} }),
      rpc: {
        open: () => { throw new Error('Unexpected stream open') },
        call: async (prefix: string, endpoint: string, body: unknown) => {
          calls.push({ prefix, endpoint, body })
          if (endpoint === 'mailAutomation/getStatus') return { ok: true, value: { phase: 'paused', health: {} } }
          if (endpoint === 'mailAutomation/checkConnection') return { ok: true, value: { imap: 'ok', smtp: 'ok' } }
          throw new Error(`Unexpected endpoint: ${endpoint}`)
        },
      },
    })
    await ctx.plugin(clientGateway)
    const off = await ctx.remote.$mount(remote)
    assert.ok(ctx.get('remote:mailAutomation'))
    let result: { status: RemoteResult<unknown>; check: RemoteResult<unknown> } | undefined
    await ctx.plugin({
      inject: ['remote', 'remote:mailAutomation'],
      async apply(child) {
        const mailApi = Reflect.get(child.remote, 'mailAutomation') as {
          getStatus(): Promise<RemoteResult<unknown>>
          checkConnection(accountId: string): Promise<RemoteResult<unknown>>
        }
        const [status, check] = await Promise.all([mailApi.getStatus(), mailApi.checkConnection('mail-1')])
        result = { status, check }
      },
    })
    assert.ok(result)
    assert.deepEqual(result.status, { ok: true, value: { phase: 'paused', health: {} } })
    assert.deepEqual(result.check, { ok: true, value: { imap: 'ok', smtp: 'ok' } })
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
      { prefix: '/api', endpoint: 'mailAutomation/getStatus', body: { args: {} } },
      { prefix: '/api', endpoint: 'mailAutomation/checkConnection', body: { args: { accountId: 'mail-1' } } },
    ])
    await off()
    assert.equal(ctx.get('remote:mailAutomation'), undefined)
  } finally { await ctx.fiber.dispose() }
})
