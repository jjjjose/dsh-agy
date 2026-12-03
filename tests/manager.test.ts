import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManagerOptions } from '../src/manager.ts'
import type { Account } from '../src/types.ts'

const mocks = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), clear: vi.fn(), refresh: vi.fn(), config: vi.fn() }))
vi.mock('../src/storage.ts', () => ({ loadPool: mocks.load, savePool: mocks.save, clearPool: mocks.clear }))
vi.mock('../src/token.ts', () => ({ refreshAccountAccess: mocks.refresh }))
vi.mock('../src/client-config.ts', () => ({ DEFAULT_OAUTH_CLIENT_CONFIG_REF: 'config', resolveOAuthClientConfig: mocks.config }))
import { AccountManager } from '../src/manager.ts'
import { parseAvailableModels } from '../src/models.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function account(): Account {
  return { id: 'test-account', refreshToken: 'test-refresh', projectId: 'test-project', enabled: true, addedAt: 0, lastUsed: 0 }
}

function manager(login = vi.fn()) {
  const unset = vi.fn().mockResolvedValue(undefined)
  const options = {
    oauth: { login }, credentials: { set: vi.fn().mockResolvedValue(undefined), unset }, credentialRef: 'test-ref', maxWaitMs: 0,
  } as unknown as ManagerOptions
  return { instance: new AccountManager(options), unset }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.load.mockResolvedValue({ version: 1, accounts: [account()], activeId: 'test-account' })
  mocks.save.mockResolvedValue(undefined)
  mocks.config.mockResolvedValue({ clientId: 'test-client', clientSecret: 'test-secret' })
})

describe('AccountManager concurrency and eligibility', () => {
  it('does not leave quota-limited accounts unhealthy after their retry window', async () => {
    mocks.load.mockResolvedValue({ accounts: [{ ...account(), accessToken: 'token', accessExpires: Date.now() + 3600000 }] })
    const { instance } = manager()
    await instance.init()
    for (let i = 0; i < 8; i++) instance.reportRateLimit('test-account', 0)
    expect((await instance.resolveAuth()).accountId).toBe('test-account')
  })

  it('reserves budget before refresh so concurrent callers use other available accounts', async () => {
    const accounts = ['a', 'b'].map((id) => ({ ...account(), id }))
    mocks.load.mockResolvedValue({ accounts, activeId: 'a' })
    const pending = deferred<{ kind: 'ok'; access: string; expires: number }>()
    mocks.refresh.mockReturnValue(pending.promise)
    const { instance } = manager()
    const requests = Array.from({ length: 60 }, () => instance.resolveAuth())
    await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2))
    pending.resolve({ kind: 'ok', access: 'token', expires: Date.now() + 3600000 })
    const auth = await Promise.all(requests)
    expect(auth).toHaveLength(60)
    expect(new Set(auth.map((a) => a.accountId))).toEqual(new Set(['a', 'b']))
  })

  it('disposal cancels queued requests and active transport signals', async () => {
    mocks.load.mockResolvedValue({ accounts: [{ ...account(), accessToken: 'token', accessExpires: Date.now() + 3600000 }] })
    const { instance } = manager()
    const model = parseAvailableModels({ models: { 'gemini-4-argon': {} } })[0]!
    const leases = await Promise.all(Array.from({ length: 4 }, () => instance.acquireRequest(model, {})))
    const rejected = expect(instance.acquireRequest(model, {})).rejects.toThrow()
    instance.dispose()
    await rejected
    expect(leases.every((lease) => lease.signal.aborted)).toBe(true)
    leases.forEach((lease) => lease.release())
  })

  it('gets catalog credentials without consuming an inference request budget', async () => {
    const a = { ...account(), accessToken: 'access', accessExpires: Date.now() + 3600000 }
    mocks.load.mockResolvedValue({ accounts: [a], activeId: a.id })
    const { instance } = manager()
    const identity = await instance.catalogIdentity()
    expect(identity).toEqual({ accountId: a.id, projectId: a.projectId })
    expect(await instance.catalogAuth(identity!)).toEqual({ ...identity, token: 'access' })
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('skips alternative accounts without the selected model/effort during rotation', async () => {
    const accounts = ['a', 'b', 'c'].map((id) => ({ ...account(), id, accessToken: `access-${id}`, accessExpires: Date.now() + 3600000 }))
    mocks.load.mockResolvedValue({ accounts, activeId: 'a' })
    const { instance } = manager()
    const selected = parseAvailableModels({ models: { 'gemini-9.1-pro-high': {} } })[0]!
    instance.resolveModel = vi.fn(async (_model, _options, auth) => {
      if (auth.accountId === 'b') throw new Error('unsupported model')
      return selected
    })
    const rotated = await instance.afterRateLimit('a', selected, { reasoning: 'high' })
    expect(rotated?.accountId).toBe('c')
    expect(instance.resolveModel).toHaveBeenCalledTimes(2)
    expect(mocks.save).toHaveBeenCalledOnce()
    instance.resolveModel = vi.fn(async () => { throw new Error('unsupported effort') })
    await expect(instance.afterRateLimit('a', selected, { reasoning: 'high' })).rejects.toThrow('No alternative')
  })

  it('loads the pool once for simultaneous callers', async () => {
    const pending = deferred<{ version: number; accounts: Account[] }>()
    mocks.load.mockReturnValue(pending.promise)
    const { instance } = manager()
    const calls = [instance.init(), instance.init(), instance.list()]
    expect(mocks.load).toHaveBeenCalledTimes(1)
    pending.resolve({ version: 1, accounts: [account()] })
    await Promise.all(calls)
  })

  it('shares token refresh across simultaneous requests', async () => {
    const pending = deferred<{ kind: 'ok'; access: string; expires: number }>()
    mocks.refresh.mockReturnValue(pending.promise)
    const { instance } = manager()
    const calls = [instance.resolveAuth(), instance.resolveAuth()]
    await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    pending.resolve({ kind: 'ok', access: 'test-access', expires: Date.now() + 3600_000 })
    expect((await Promise.all(calls)).map((a) => a.token)).toEqual(['test-access', 'test-access'])
  })

  it.each(['disabled', 'limited', 'cooldown'])('never falls back to a %s account', async (kind) => {
    const a = account()
    if (kind === 'disabled') a.enabled = false
    if (kind === 'limited') a.rateLimitedUntil = { all: Date.now() + 60_000 }
    if (kind === 'cooldown') a.coolingDownUntil = Date.now() + 60_000
    mocks.load.mockResolvedValue({ version: 1, accounts: [a] })
    const { instance } = manager()
    await expect(instance.resolveAuth()).rejects.toThrow('No usable')
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('disables a revoked account and removes its mirrored credentials', async () => {
    mocks.refresh.mockResolvedValue({ kind: 'revoked' })
    const { instance, unset } = manager()
    await expect(instance.resolveAuth()).rejects.toThrow('revoked')
    expect(unset).toHaveBeenCalledOnce()
    expect((await instance.list())[0]?.enabled).toBe(false)
  })

  it('reports the earliest enabled account deadline without inventing a source for legacy windows', async () => {
    const future = Date.now() + 120_000
    mocks.load.mockResolvedValue({ accounts: [
      { ...account(), id: 'disabled', enabled: false, rateLimitedUntil: { all: future - 60_000 } },
      { ...account(), id: 'later', rateLimitedUntil: { all: future + 60_000 }, rateLimitSource: 'fallback' },
      { ...account(), rateLimitedUntil: { all: future } },
    ] })
    await expect(manager().instance.resolveAuth()).rejects.toThrow(`${new Date(future).toISOString()} (source unknown)`)
  })

  it('accepts a short rate-limit delay and never shortens an existing limit', async () => {
    const { instance } = manager()
    await instance.init()
    instance.reportRateLimit('test-account', 100)
    const first = mocks.save.mock.calls.at(-1)![0].accounts[0].rateLimitedUntil.all as number
    instance.reportRateLimit('test-account', 0)
    expect(mocks.save.mock.calls.at(-1)![0].accounts[0].rateLimitedUntil.all).toBe(first)
    await expect(instance.resolveAuth()).rejects.toThrow('No usable')
  })

  it.each([
    [undefined, 30 * 60_000, 'estimated by plugin'],
    [172_800_000, 172_800_000, 'reported by Google'],
  ] as const)('explains the effective retry window for hint %s', async (hint, expected, label) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    try {
      const { instance } = manager()
      await instance.init()
      instance.reportRateLimit('test-account', hint)
      await expect(instance.resolveAuth()).rejects.toThrow(`${new Date(Date.now() + expected).toISOString()} (${label})`)
    } finally { clock.mockRestore() }
  })

  it('aborts in-flight refresh when disposed', async () => {
    const pending = deferred<{ kind: 'ok'; access: string; expires: number }>()
    mocks.refresh.mockReturnValue(pending.promise)
    const { instance } = manager()
    const request = instance.resolveAuth()
    const rejected = expect(request).rejects.toThrow()
    await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce())
    const signal = mocks.refresh.mock.calls[0]![2] as AbortSignal
    instance.dispose()
    expect(signal.aborted).toBe(true)
    pending.resolve({ kind: 'ok', access: 'test-access', expires: Date.now() + 3600_000 })
    await rejected
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('does not resurrect a removed account after refresh finishes', async () => {
    const pending = deferred<{ kind: 'ok'; access: string; expires: number }>()
    mocks.refresh.mockReturnValue(pending.promise)
    const { instance } = manager()
    const request = instance.resolveAuth()
    const rejected = expect(request).rejects.toThrow('changed')
    await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce())
    await instance.remove('test-account')
    pending.resolve({ kind: 'ok', access: 'test-access', expires: Date.now() + 3600_000 })
    await rejected
    expect(await instance.list()).toEqual([])
  })

  it('cancels login even when the OAuth provider ignores abort', async () => {
    const login = vi.fn(() => new Promise<never>(() => {}))
    const { instance } = manager(login)
    const request = instance.startLogin()
    const rejected = expect(request).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(login).toHaveBeenCalledOnce())
    instance.cancelLogin()
    await rejected
    instance.dispose()
    await expect(instance.init()).rejects.toThrow('disposed')
  })
})
