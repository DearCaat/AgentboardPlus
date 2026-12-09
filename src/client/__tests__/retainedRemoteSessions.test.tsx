import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import TestRenderer, { act } from 'react-test-renderer'
import type { RetainedRemoteSessionView, Session } from '@shared/types'
import SessionList from '../components/SessionList'
import { useLocale } from '../locale'
import { useSessionOrganizationStore } from '../stores/sessionOrganizationStore'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'

const globalAny = globalThis as typeof globalThis & {
  window?: Window & typeof globalThis
  document?: Document
}

const originalWindow = globalAny.window
const originalDocument = globalAny.document
const originalFetch = globalThis.fetch
const originalResumeAction = useSessionOrganizationStore.getState().resumeRetainedSession
const originalDismissAction = useSessionOrganizationStore.getState().dismissRetainedSession

function makeRetained(overrides: Partial<RetainedRemoteSessionView> = {}): RetainedRemoteSessionView {
  return {
    sessionId: 'remote:remote-host:work:@1',
    workspaceId: 'ws-1',
    host: 'remote-host',
    tmuxName: 'work',
    windowName: 'work-alpha',
    tmuxWindow: 'work:@1',
    projectPath: '/srv/project',
    agentType: 'claude',
    agentSessionId: '11111111-1111-1111-1111-111111111111',
    canAutoResume: true,
    status: 'offline',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'remote:remote-host:work:@9',
    name: 'work-alpha',
    tmuxWindow: 'work:@9',
    projectPath: '/srv/project',
    status: 'working',
    lastActivity: '2026-01-01T00:01:00.000Z',
    createdAt: '2026-01-01T00:01:00.000Z',
    source: 'external',
    host: 'remote-host',
    remote: true,
    ...overrides,
  }
}

function textContent(node: TestRenderer.ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : textContent(child)))
    .join('')
}

beforeAll(() => {
  globalAny.window = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
  } as unknown as Window & typeof globalThis

  globalAny.document = {
    documentElement: { lang: 'en' },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Document
})

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 64))
  globalAny.window = originalWindow
  globalAny.document = originalDocument
})

beforeEach(() => {
  useLocale.setState({ locale: 'en' })
  useSettingsStore.setState({
    sessionSortMode: 'created',
    sessionSortDirection: 'desc',
    showProjectName: true,
    showLastUserMessage: true,
    showSessionIdPrefix: false,
    projectFilters: [],
    hostFilters: [],
  })
  useSessionStore.setState({
    sessions: [],
    exitingSessions: new Map(),
    hostStatuses: [],
  })
  useSessionOrganizationStore.setState({
    profileId: null,
    ready: false,
    available: false,
    error: null,
    workspace: { id: 'default', sessionIds: null },
    workspaces: [{ id: 'default', name: 'Default' }],
    organization: { groups: [], sessions: {} },
    retainedSessions: [],
    resumeRetainedSession: originalResumeAction,
    dismissRetainedSession: originalDismissAction,
  })
})

afterEach(() => {
  globalThis.fetch = originalFetch
  useSessionOrganizationStore.setState({
    resumeRetainedSession: originalResumeAction,
    dismissRetainedSession: originalDismissAction,
  })
})

describe('sessionOrganizationStore retainedSessions', () => {
  test('loads and refreshes retainedSessions from /api/workspace/organization', async () => {
    const first = makeRetained({ sessionId: 'remote:host-a:work:@1', host: 'host-a' })
    const second = makeRetained({ sessionId: 'remote:host-a:work:@2', host: 'host-a', status: 'failed' })
    let call = 0
    globalThis.fetch = (async () => {
      call += 1
      return new Response(JSON.stringify({
        groups: [{ id: 'g1', name: 'Group 1', color: 'blue' }],
        sessions: {},
        workspace: { id: 'ws-1', sessionIds: [first.sessionId] },
        workspaces: [{ id: 'default', name: 'Default' }, { id: 'ws-1', name: 'WS 1' }],
        retainedSessions: call === 1 ? [first] : [second],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch

    await useSessionOrganizationStore.getState().load('admin')
    expect(useSessionOrganizationStore.getState().retainedSessions).toEqual([first])
    expect(useSessionOrganizationStore.getState().workspace.id).toBe('ws-1')

    await useSessionOrganizationStore.getState().refresh()
    expect(useSessionOrganizationStore.getState().retainedSessions).toEqual([second])
  })

  test('resumeRetainedSession posts to /api/workspace/retained/:id/resume and applies returned workspaceView', async () => {
    const item = makeRetained({ sessionId: 'remote:host-a:work:@1', host: 'host-a', status: 'failed' })
    const resumedSession = makeSession({ id: 'remote:host-a:work:@5', host: 'host-a' })
    const requests: Array<{ url: string; method?: string; headers?: Record<string, string> }> = []

    useSessionOrganizationStore.setState({
      profileId: 'admin',
      available: true,
      workspace: { id: 'ws-1', sessionIds: [item.sessionId] },
      retainedSessions: [item],
    })

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method,
        headers: init?.headers as Record<string, string>,
      })
      return new Response(JSON.stringify({
        organization: { groups: [], sessions: { [resumedSession.id]: { title: 'Restored' } } },
        workspace: { id: 'ws-1', sessionIds: [resumedSession.id] },
        workspaces: [{ id: 'default', name: 'Default' }, { id: 'ws-1', name: 'WS 1' }],
        retainedSessions: [],
        session: resumedSession,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch

    const returned = await useSessionOrganizationStore.getState().resumeRetainedSession(item.sessionId)
    expect(returned).toEqual(resumedSession)
    expect(requests).toEqual([
      {
        url: '/api/workspace/retained/remote%3Ahost-a%3Awork%3A%401/resume',
        method: 'POST',
        headers: {
          'X-AgentBoard-Profile': 'admin',
          'X-AgentBoard-Workspace': 'ws-1',
        },
      },
    ])
    expect(useSessionOrganizationStore.getState().retainedSessions).toEqual([])
    expect(useSessionOrganizationStore.getState().workspace.sessionIds).toEqual([resumedSession.id])
  })

  test('dismissRetainedSession deletes /api/workspace/retained/:id and removes the item', async () => {
    const item = makeRetained({ sessionId: 'remote:host-a:work:@1', host: 'host-a' })
    const other = makeRetained({ sessionId: 'remote:host-a:work:@2', host: 'host-a' })
    const requests: Array<{ url: string; method?: string }> = []

    useSessionOrganizationStore.setState({
      profileId: 'admin',
      available: true,
      workspace: { id: 'ws-1', sessionIds: [item.sessionId, other.sessionId] },
      retainedSessions: [item, other],
    })

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method })
      return new Response(JSON.stringify({
        organization: { groups: [], sessions: {} },
        workspace: { id: 'ws-1', sessionIds: [other.sessionId] },
        workspaces: [{ id: 'default', name: 'Default' }, { id: 'ws-1', name: 'WS 1' }],
        retainedSessions: [other],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch

    await useSessionOrganizationStore.getState().dismissRetainedSession(item.sessionId)
    expect(requests).toEqual([
      { url: '/api/workspace/retained/remote%3Ahost-a%3Awork%3A%401', method: 'DELETE' },
    ])
    expect(useSessionOrganizationStore.getState().retainedSessions).toEqual([other])
  })
})

describe('SessionList retained remote cards', () => {
  test('renders retained cards inside their group even when live filteredSessions is empty', () => {
    const groupedItem = makeRetained({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'offline',
      canAutoResume: true,
    })

    useSessionOrganizationStore.setState({
      profileId: 'admin',
      available: true,
      organization: {
        groups: [{ id: 'g1', name: 'Remote Group', color: 'blue' }],
        sessions: { [groupedItem.sessionId]: { groupId: 'g1', title: 'Custom Title' } },
      },
      retainedSessions: [groupedItem],
    })

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={[]}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })

    const groupEl = renderer.root.findByProps({ 'data-testid': 'session-group' })
    const cardsInGroup = groupEl.findAllByProps({ 'data-testid': 'retained-remote-session-card' })
    expect(cardsInGroup).toHaveLength(1)
    expect(textContent(cardsInGroup[0]!)).toContain('Custom Title')
    expect(textContent(cardsInGroup[0]!)).toContain('Waiting for host')
    const resumeBtn = cardsInGroup[0]!.findByProps({ 'data-testid': 'retained-remote-resume-button' })
    expect(resumeBtn.props.disabled).toBe(true)

    act(() => renderer.unmount())
  })

  test('renders status labels, button states, and triggers resume/dismiss callbacks', async () => {
    const offlineItem = makeRetained({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'offline',
      canAutoResume: true,
    })
    const resumingItem = makeRetained({
      sessionId: 'remote:host-a:work:@2',
      host: 'host-a',
      status: 'resuming',
      canAutoResume: true,
    })
    const manualItem = makeRetained({
      sessionId: 'remote:host-a:work:@3',
      host: 'host-a',
      status: 'needs-manual',
      canAutoResume: false,
    })
    const failedItem = makeRetained({
      sessionId: 'remote:host-a:work:@4',
      host: 'host-a',
      status: 'failed',
      canAutoResume: true,
    })

    const resumedCalls: string[] = []
    const dismissedCalls: string[] = []
    const selectedCalls: string[] = []
    const createdSession = makeSession({ id: 'remote:host-a:work:@99', host: 'host-a' })

    useSessionStore.setState({
      hostStatuses: [{ host: 'host-a', ok: true, lastUpdated: '2026-01-01T00:00:00.000Z' }],
    })
    useSessionOrganizationStore.setState({
      profileId: 'admin',
      available: true,
      organization: { groups: [], sessions: {} },
      retainedSessions: [offlineItem, resumingItem, manualItem, failedItem],
      resumeRetainedSession: async (id: string) => {
        resumedCalls.push(id)
        return createdSession
      },
      dismissRetainedSession: async (id: string) => {
        dismissedCalls.push(id)
      },
    })

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={[]}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={(id) => selectedCalls.push(id)}
          onRename={() => {}}
        />
      )
    })

    const cards = renderer.root.findAllByProps({ 'data-testid': 'retained-remote-session-card' })
    expect(cards).toHaveLength(4)

    const byId = new Map(cards.map((c) => [c.props['data-retained-session-id'] as string, c]))

    // offline
    const offlineCard = byId.get(offlineItem.sessionId)!
    expect(textContent(offlineCard)).toContain('Waiting for host')
    expect(offlineCard.findByProps({ 'data-testid': 'retained-remote-resume-button' }).props.disabled).toBe(true)

    // resuming
    const resumingCard = byId.get(resumingItem.sessionId)!
    expect(textContent(resumingCard)).toContain('Resuming…')
    expect(resumingCard.findByProps({ 'data-testid': 'retained-remote-resume-button' }).props.disabled).toBe(true)

    // needs-manual
    const manualCard = byId.get(manualItem.sessionId)!
    expect(textContent(manualCard)).toContain('Needs reopen')
    const manualBtn = manualCard.findByProps({ 'data-testid': 'retained-remote-resume-button' })
    expect(textContent(manualBtn)).toContain('Reopen')
    expect(manualBtn.props.disabled).toBe(false)

    // failed
    const failedCard = byId.get(failedItem.sessionId)!
    expect(textContent(failedCard)).toContain('Resume failed')
    const failedBtn = failedCard.findByProps({ 'data-testid': 'retained-remote-resume-button' })
    expect(textContent(failedBtn)).toContain('Resume')
    expect(failedBtn.props.disabled).toBe(false)

    // Click Resume on failed card and Reopen on manual card
    await act(async () => {
      await failedBtn.props.onClick()
    })
    await act(async () => {
      await manualBtn.props.onClick()
    })
    expect(resumedCalls).toEqual([failedItem.sessionId, manualItem.sessionId])
    expect(selectedCalls).toEqual([createdSession.id, createdSession.id])

    // Click Dismiss on offline card
    const dismissBtn = offlineCard.findByProps({ 'data-testid': 'retained-remote-dismiss-button' })
    act(() => {
      dismissBtn.props.onClick()
    })
    expect(dismissedCalls).toEqual([offlineItem.sessionId])

    // When hostStatuses marks host offline, non-resuming manual/failed cards become disabled
    act(() => {
      useSessionStore.setState({
        hostStatuses: [{ host: 'host-a', ok: false, lastUpdated: '2026-01-01T00:00:00.000Z' }],
      })
    })
    expect(manualCard.findByProps({ 'data-testid': 'retained-remote-resume-button' }).props.disabled).toBe(true)
    expect(failedCard.findByProps({ 'data-testid': 'retained-remote-resume-button' }).props.disabled).toBe(true)
    expect(textContent(failedCard)).toContain('Waiting for host')

    act(() => renderer.unmount())
  })
})
