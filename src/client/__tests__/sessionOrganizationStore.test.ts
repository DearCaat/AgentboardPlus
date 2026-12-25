import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { useSessionOrganizationStore } from '../stores/sessionOrganizationStore'

const originalFetch = globalThis.fetch

interface PutCall {
  url: string
  method: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

let putCalls: PutCall[] = []

function resetStore(workspace: { id: string; sessionIds: string[] | null }, name = 'All') {
  useSessionOrganizationStore.setState({
    profileId: 'admin',
    ready: true,
    available: true,
    error: null,
    workspace,
    workspaces: [{ id: workspace.id, name }],
    retainedSessions: [],
    organization: { groups: [], sessions: {} },
  })
}

async function flushPromises() {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  putCalls = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? 'GET'
    if (method === 'PUT') {
      putCalls.push({
        url,
        method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  resetStore({ id: 'default', sessionIds: null })
})

describe('sessionOrganizationStore.addWorkspaceSession', () => {
  test('in default workspace sets title in a single PUT when title is provided', async () => {
    resetStore({ id: 'default', sessionIds: null })

    useSessionOrganizationStore.getState().addWorkspaceSession('ops-2:@1', 'ops')
    await flushPromises()

    expect(useSessionOrganizationStore.getState().organization.sessions['ops-2:@1']).toEqual({ title: 'ops' })
    expect(putCalls).toHaveLength(1)
    expect(putCalls[0]).toMatchObject({
      url: '/api/workspace/organization',
      method: 'PUT',
      headers: {
        'X-AgentBoard-Profile': 'admin',
        'X-AgentBoard-Workspace': 'default',
      },
      body: {
        groups: [],
        sessions: { 'ops-2:@1': { title: 'ops' } },
        workspaceSessionIds: null,
      },
    })
  })

  test('in default workspace is a no-op when title is omitted or blank', async () => {
    resetStore({ id: 'default', sessionIds: null })

    useSessionOrganizationStore.getState().addWorkspaceSession('ops-2:@1')
    useSessionOrganizationStore.getState().addWorkspaceSession('ops-2:@1', '   ')
    await flushPromises()

    expect(useSessionOrganizationStore.getState().organization.sessions).toEqual({})
    expect(putCalls).toHaveLength(0)
  })

  test('in named workspace adds membership and title atomically in one PUT', async () => {
    resetStore({ id: 'ws-1', sessionIds: ['existing'] }, 'Focus')

    useSessionOrganizationStore.getState().addWorkspaceSession('ops-2:@1', 'ops')
    await flushPromises()

    const state = useSessionOrganizationStore.getState()
    expect(state.workspace.sessionIds).toEqual(['existing', 'ops-2:@1'])
    expect(state.organization.sessions['ops-2:@1']).toEqual({ title: 'ops' })
    expect(putCalls).toHaveLength(1)
    expect(putCalls[0]).toMatchObject({
      url: '/api/workspace/organization',
      method: 'PUT',
      headers: {
        'X-AgentBoard-Profile': 'admin',
        'X-AgentBoard-Workspace': 'ws-1',
      },
      body: {
        groups: [],
        sessions: { 'ops-2:@1': { title: 'ops' } },
        workspaceSessionIds: ['existing', 'ops-2:@1'],
      },
    })
  })
})
