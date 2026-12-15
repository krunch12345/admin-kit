import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configureStore } from '@reduxjs/toolkit'
import type { BaseQueryApi } from '@reduxjs/toolkit/query'
import { createAdminBaseQuery } from './createAdminBaseQuery'
import { loginSlice } from './loginSlice'
import { showAlertSlice } from '../ui/Alert/showAlertSlice'

const jsonResponse = (status: number, body: unknown): Response => (
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
)

const getFetchUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

const getFetchHeader = (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  name: string,
): string | null => {
  if (input instanceof Request) return input.headers.get(name)

  const { headers } = init ?? {}
  if (headers instanceof Headers) return headers.get(name)
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase())
    return found?.[1] ?? null
  }
  if (headers && typeof headers === 'object') {
    const record = headers as Record<string, string>
    return record[name] ?? record[name.toLowerCase()] ?? null
  }
  return null
}

const createTestStore = () => configureStore({
  reducer: {
    [loginSlice.name]: loginSlice.reducer,
    [showAlertSlice.name]: showAlertSlice.reducer,
  },
  preloadedState: {
    login: {
      ...loginSlice.getInitialState(),
      accessToken: 'access-token',
      isAuthChecked: true,
    },
  },
})

const createBaseQueryApi = (store: ReturnType<typeof createTestStore>): BaseQueryApi => ({
  signal: new AbortController().signal,
  abort: () => undefined,
  dispatch: store.dispatch,
  getState: store.getState,
  extra: undefined,
  endpoint: 'testEndpoint',
  type: 'mutation',
})

describe('createAdminBaseQuery CSRF recovery', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('retries CSRF fetch when 403 message mentions CSRF without a code', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse(403, { message: 'Invalid CSRF token' }))
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: 'fresh-csrf' }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))

    const store = createTestStore()
    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/mutate', method: 'POST', body: { value: 1 } },
      createBaseQueryApi(store),
      {},
    )

    expect(result.data).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)

    const urls = fetchMock.mock.calls.map(([input]) => getFetchUrl(input))
    expect(urls[0]).toContain('/api/mutate')
    expect(urls[1]).toContain('/api/csrfToken')
    expect(urls[2]).toContain('/api/mutate')

    const retryCall = fetchMock.mock.calls[2]
    expect(getFetchHeader(retryCall?.[0] as RequestInfo | URL, retryCall?.[1], 'csrf-token')).toBe('fresh-csrf')
  })

  it('does not CSRF-retry when 403 has a null code and a non-CSRF message', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { message: 'Forbidden', code: null }))

    const store = createTestStore()
    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/mutate', method: 'POST', body: { value: 1 } },
      createBaseQueryApi(store),
      {},
    )

    expect(result.error?.status).toBe(403)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getFetchUrl(fetchMock.mock.calls[0]?.[0] as RequestInfo | URL)).toContain('/api/mutate')
  })

  it('stores role from refresh response when retrying after 401', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse(401, { message: 'Unauthorized' }))
      .mockResolvedValueOnce(jsonResponse(200, {
        accessToken: 'refreshed-access',
        email: 'admin@test',
        id: 'user-1',
        role: 'admin',
      }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))

    const store = createTestStore()
    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/protected', method: 'GET' },
      createBaseQueryApi(store),
      {},
    )

    expect(result.data).toEqual({ ok: true })
    expect(store.getState().login.accessToken).toBe('refreshed-access')
    expect(store.getState().login.role).toBe('admin')
    expect(fetchMock).toHaveBeenCalledTimes(3)

    const refreshCallUrl = getFetchUrl(fetchMock.mock.calls[1]?.[0] as RequestInfo | URL)
    expect(refreshCallUrl).toContain('/api/auth/refresh')
  })

  it('does not CSRF-retry when 403 omits code and the message is not CSRF-related', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { message: 'Insufficient permissions' }))

    const store = createTestStore()
    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/mutate', method: 'POST', body: { value: 1 } },
      createBaseQueryApi(store),
      {},
    )

    expect(result.error?.status).toBe(403)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries FormData POST after 401 with refreshed Bearer token', async () => {
    const fetchMock = vi.mocked(fetch)
    const formData = new FormData()
    formData.append('file', new Blob(['img']), 'photo.jpg')

    fetchMock
      .mockResolvedValueOnce(jsonResponse(401, { message: 'Invalid token', code: 'INVALID_TOKEN' }))
      .mockResolvedValueOnce(jsonResponse(200, {
        accessToken: 'refreshed-access',
        email: 'admin@test',
        id: 'user-1',
      }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))

    const store = createTestStore()
    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/images', method: 'POST', body: formData },
      createBaseQueryApi(store),
      {},
    )

    expect(result.data).toEqual({ ok: true })
    expect(store.getState().login.accessToken).toBe('refreshed-access')
    expect(fetchMock).toHaveBeenCalledTimes(3)

    const urls = fetchMock.mock.calls.map(([input]) => getFetchUrl(input))
    expect(urls[0]).toContain('/api/images')
    expect(urls[1]).toContain('/api/auth/refresh')
    expect(urls[2]).toContain('/api/images')

    const retryCall = fetchMock.mock.calls[2]
    expect(getFetchHeader(retryCall?.[0] as RequestInfo | URL, retryCall?.[1], 'Authorization'))
      .toBe('Bearer refreshed-access')
    expect(getFetchHeader(retryCall?.[0] as RequestInfo | URL, retryCall?.[1], 'Content-Type'))
      .not.toBe('application/json')
  })
  it('refreshes and retries mutate when CSRF retry returns 401', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse(403, { message: 'Invalid CSRF token', code: 'EBADCSRFTOKEN' }))
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: 'fresh-csrf' }))
      .mockResolvedValueOnce(jsonResponse(401, { message: 'Invalid token', code: 'INVALID_TOKEN' }))
      .mockResolvedValueOnce(jsonResponse(200, {
        accessToken: 'refreshed-after-csrf',
        email: 'admin@test',
        id: 'user-1',
      }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))

    const store = createTestStore()
    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/posts', method: 'POST', body: { title: 'draft' } },
      createBaseQueryApi(store),
      {},
    )

    expect(result.data).toEqual({ ok: true })
    expect(store.getState().login.accessToken).toBe('refreshed-after-csrf')
    expect(fetchMock).toHaveBeenCalledTimes(5)

    const urls = fetchMock.mock.calls.map(([input]) => getFetchUrl(input))
    expect(urls[0]).toContain('/api/posts')
    expect(urls[1]).toContain('/api/csrfToken')
    expect(urls[2]).toContain('/api/posts')
    expect(urls[3]).toContain('/api/auth/refresh')
    expect(urls[4]).toContain('/api/posts')

    const finalCall = fetchMock.mock.calls[4]
    expect(getFetchHeader(finalCall?.[0] as RequestInfo | URL, finalCall?.[1], 'Authorization'))
      .toBe('Bearer refreshed-after-csrf')
    expect(getFetchHeader(finalCall?.[0] as RequestInfo | URL, finalCall?.[1], 'csrf-token'))
      .toBe('fresh-csrf')
  })

  it('completes mutate after CSRF then refresh without requiring reload', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse(403, { message: 'csrf', code: 'csrf' }))
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: 'csrf-2' }))
      .mockResolvedValueOnce(jsonResponse(401, { message: 'Unauthorized' }))
      .mockResolvedValueOnce(jsonResponse(200, {
        accessToken: 'alive-token',
        email: 'admin@test',
        id: 'user-1',
        role: 'admin',
      }))
      .mockResolvedValueOnce(jsonResponse(200, { saved: true }))

    const store = createTestStore()
    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/images/meta', method: 'PATCH', body: { id: 'img-1', alt: 'x' } },
      createBaseQueryApi(store),
      {},
    )

    expect(result.error).toBeUndefined()
    expect(result.data).toEqual({ saved: true })
    expect(store.getState().login.accessToken).toBe('alive-token')
    expect(store.getState().login.role).toBe('admin')
  })

  it('runs refresh when accessToken is missing but session is recoverable', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, {
        accessToken: 'recovered-access',
        email: 'admin@test',
        id: 'user-1',
        role: 'admin',
      }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))

    const store = configureStore({
      reducer: {
        [loginSlice.name]: loginSlice.reducer,
        [showAlertSlice.name]: showAlertSlice.reducer,
      },
      preloadedState: {
        login: {
          ...loginSlice.getInitialState(),
          accessToken: null,
          isAuthChecked: true,
        },
      },
    })

    const baseQuery = createAdminBaseQuery({ baseUrl: 'http://localhost/api' })
    const result = await baseQuery(
      { url: '/protected', method: 'GET' },
      createBaseQueryApi(store),
      {},
    )

    expect(result.data).toEqual({ ok: true })
    expect(store.getState().login.accessToken).toBe('recovered-access')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const urls = fetchMock.mock.calls.map(([input]) => getFetchUrl(input))
    expect(urls[0]).toContain('/api/auth/refresh')
    expect(urls[1]).toContain('/api/protected')
    expect(getFetchHeader(
      fetchMock.mock.calls[1]?.[0] as RequestInfo | URL,
      fetchMock.mock.calls[1]?.[1],
      'Authorization',
    )).toBe('Bearer recovered-access')
  })
})
