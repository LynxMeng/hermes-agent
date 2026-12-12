import { JsonRpcGatewayError } from '@hermes/shared'
import { atom, type WritableAtom } from 'nanostores'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { dispatchNativeNotification, gatewayRouteState, notify, requestGatewayForAgent } = vi.hoisted(() => ({
  dispatchNativeNotification: vi.fn(),
  gatewayRouteState: vi.fn(),
  notify: vi.fn(),
  requestGatewayForAgent: vi.fn()
}))

vi.mock('@/app/routes', () => ({ INBOX_ROUTE: '/inbox' }))
vi.mock('@/store/connections', () => ({ $activeConnectionId: atom<null | string>('local') }))
vi.mock('@/store/gateway', () => ({ gatewayRouteState, requestGatewayForAgent }))
vi.mock('@/store/profile', () => ({ $activeGatewayProfile: atom('default'), $profilesByConnection: atom(new Map()) }))
vi.mock('@/store/session', () => ({ $gatewayState: atom('open') }))
vi.mock('@/store/native-notifications', () => ({ dispatchNativeNotification }))
vi.mock('@/store/notifications', () => ({ notify }))

import { $connectionsRegistry } from '@/store/connection-registry-state'
import { $activeConnectionId as activeConnectionId } from '@/store/connections'
import { noteGatewaySocketState } from '@/store/gateway-socket-states'
import { $changeEventsAvailable, notifySessionsChanged } from '@/store/live-sync'
import { $activeGatewayProfile, $profilesByConnection } from '@/store/profile'
import { $gatewayState } from '@/store/session'
import type { ProfileInfo } from '@/types/hermes'

import {
  $inboxAvailable,
  $inboxItems,
  $inboxLoaded,
  $inboxLoadError,
  $inboxPartial,
  $inboxProfiles,
  $inboxUnreadCount,
  _resetInboxForTests,
  type InboxItem,
  isCurrentInboxItem,
  markInboxItemRead,
  refreshInbox,
  watchInbox
} from './inbox'

// The real atom is read-only; the mock above is writable so tests can switch source.
const $activeConnectionId = activeConnectionId as WritableAtom<null | string>

const item = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
  delivered_at: 1_700_000_000,
  job_id: `job-${id}`,
  job_name: `Job ${id}`,
  preview: `result ${id}`,
  running: false,
  session_id: id,
  unread: true,
  ...over
})

function serveList(items: InboxItem[]) {
  requestGatewayForAgent.mockImplementationOnce(async () => ({
    items,
    unread_count: items.filter(entry => entry.unread).length
  }))
}

function roster(...names: string[]): ProfileInfo[] {
  return names.map(name => ({
    name,
    is_default: name === 'default',
    path: '',
    has_env: false,
    model: null,
    provider: null,
    skill_count: 0
  }))
}

beforeEach(() => {
  $profilesByConnection.set(new Map())
  $connectionsRegistry.set(null)
  $changeEventsAvailable.set(false)
  $activeConnectionId.set('local')
  $activeGatewayProfile.set('default')
  $gatewayState.set('open')
  _resetInboxForTests()
  dispatchNativeNotification.mockReset()
  gatewayRouteState.mockReset()
  notify.mockReset()
  requestGatewayForAgent.mockReset()
})

describe('inbox store', () => {
  it('notifies only for unread runs that finish after the first list (the baseline)', async () => {
    // Launch: two unread results already waiting, one run still going.
    serveList([item('a'), item('b'), item('c', { running: true })])
    await refreshInbox()

    expect($inboxAvailable.get()).toBe(true)
    expect($inboxUnreadCount.get()).toBe(3)
    expect(notify).not.toHaveBeenCalled()
    expect(dispatchNativeNotification).not.toHaveBeenCalled()

    // c finishes and d lands; a and b are still listed and must not re-announce.
    serveList([item('d'), item('c'), item('a'), item('b')])
    await refreshInbox()

    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0].message).toContain('Open the Inbox')
    expect(dispatchNativeNotification).toHaveBeenCalledTimes(1)
    expect(dispatchNativeNotification.mock.calls[0][0]).toMatchObject({
      activate: '/inbox',
      global: true,
      kind: 'inbox'
    })

    // The same list again is not news.
    serveList([item('d'), item('c'), item('a'), item('b')])
    await refreshInbox()

    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('rolls an optimistic read back when inbox.read fails, and keeps it through a stale page', async () => {
    serveList([item('a'), item('b')])
    await refreshInbox()

    requestGatewayForAgent.mockRejectedValueOnce(new Error('boom'))
    await expect(markInboxItemRead($inboxItems.get()[0])).rejects.toThrow('boom')

    expect($inboxItems.get().find(entry => entry.session_id === 'a')?.unread).toBe(true)
    expect($inboxUnreadCount.get()).toBe(2)

    // A successful read whose ack races an older list page that still says unread.
    let ack!: () => void
    requestGatewayForAgent.mockImplementationOnce(() => new Promise(resolve => (ack = () => resolve({}))))
    const write = markInboxItemRead($inboxItems.get()[0])

    expect($inboxUnreadCount.get()).toBe(1)

    serveList([item('a'), item('b')])
    await refreshInbox()

    expect($inboxItems.get().find(entry => entry.session_id === 'a')?.unread).toBe(false)
    expect($inboxUnreadCount.get()).toBe(1)
    ack()
    await write
    expect(requestGatewayForAgent).toHaveBeenCalledWith('local', 'default', 'inbox.read', {
      read: true,
      session_id: 'a'
    })
  })

  it('hides the inbox on a backend without inbox.list, with no error toast', async () => {
    serveList([item('a')])
    await refreshInbox()
    expect($inboxAvailable.get()).toBe(true)

    requestGatewayForAgent.mockRejectedValueOnce(Object.assign(new Error('unknown method'), { code: -32601 }))
    await refreshInbox()

    expect($inboxAvailable.get()).toBe(false)
    expect($inboxItems.get()).toEqual([])
    expect($inboxUnreadCount.get()).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })

  it('coalesces refreshes requested while one is in flight into a single follow-up', async () => {
    let release!: () => void
    requestGatewayForAgent.mockImplementationOnce(
      () => new Promise(resolve => (release = () => resolve({ items: [], unread_count: 0 })))
    )
    serveList([item('a')])

    const first = refreshInbox()
    void refreshInbox()
    void refreshInbox()
    release()
    await first

    expect(requestGatewayForAgent).toHaveBeenCalledTimes(2)
    expect($inboxItems.get().map(entry => entry.session_id)).toEqual(['a'])
  })

  it('routes inbox.list and inbox.read through the active connection, not the profile name alone', async () => {
    $activeConnectionId.set('homelab')
    $activeGatewayProfile.set('marina')
    serveList([item('a')])
    await refreshInbox()
    requestGatewayForAgent.mockResolvedValueOnce({})
    await markInboxItemRead($inboxItems.get()[0])

    expect(requestGatewayForAgent).toHaveBeenNthCalledWith(1, 'homelab', 'marina', 'inbox.list', { limit: 200 })
    expect(requestGatewayForAgent).toHaveBeenNthCalledWith(2, 'homelab', 'marina', 'inbox.read', {
      read: true,
      session_id: 'a'
    })
  })

  it('drops the old scope at once on a switch, and its late reply neither paints nor announces', async () => {
    const stop = watchInbox()
    serveList([item('a')])
    await refreshInbox()
    expect($inboxItems.get()).toHaveLength(1)

    let releaseA!: () => void
    requestGatewayForAgent.mockImplementationOnce(
      () => new Promise(resolve => (releaseA = () => resolve({ items: [item('late'), item('a')], unread_count: 2 })))
    )
    const pending = refreshInbox()

    $activeGatewayProfile.set('work')

    expect($inboxItems.get()).toEqual([])
    expect($inboxUnreadCount.get()).toBe(0)

    serveList([item('b')])
    releaseA()
    await pending

    expect(notify).not.toHaveBeenCalled()
    expect($inboxItems.get().map(entry => entry.session_id)).toEqual(['b'])
    stop()
  })

  it('asks for the whole server window so every counted unread run is listed', async () => {
    serveList([item('a')])
    await refreshInbox()

    expect(requestGatewayForAgent).toHaveBeenCalledWith('local', 'default', 'inbox.list', { limit: 200 })
  })

  it('flags a failed first load (not a missing method) and clears it once a list lands', async () => {
    requestGatewayForAgent.mockRejectedValueOnce(new Error('socket hang up'))
    await refreshInbox()

    expect($inboxLoaded.get()).toBe(false)
    expect($inboxLoadError.get()).toBe(true)

    serveList([item('a')])
    await refreshInbox()

    expect($inboxLoaded.get()).toBe(true)
    expect($inboxLoadError.get()).toBe(false)

    // A failure after a landed list keeps the list and raises no error state.
    requestGatewayForAgent.mockRejectedValueOnce(new Error('socket hang up'))
    await refreshInbox()
    expect($inboxLoadError.get()).toBe(false)
    expect($inboxItems.get()).toHaveLength(1)
  })

  it('merges only the current source, sorting by delivery time and preserving colliding ids on read', async () => {
    $profilesByConnection.set(
      new Map([
        ['local', roster('default', 'work', 'empty')],
        ['remote', roster('unrelated')]
      ])
    )
    serveList([item('same')])
    serveList([item('same', { delivered_at: 1_800_000_000 })])
    serveList([])
    await refreshInbox()

    expect(requestGatewayForAgent).toHaveBeenCalledTimes(3)
    expect($inboxProfiles.get()).toEqual(['default', 'work', 'empty'])
    expect($inboxItems.get().map(row => row.profile)).toEqual(['work', 'default'])
    expect($inboxUnreadCount.get()).toBe(2)
    const work = $inboxItems.get()[0]
    requestGatewayForAgent.mockResolvedValueOnce({})
    await markInboxItemRead(work)

    expect(requestGatewayForAgent).toHaveBeenLastCalledWith('local', 'work', 'inbox.read', {
      read: true,
      session_id: 'same'
    })
    expect($inboxItems.get().map(row => row.unread)).toEqual([false, true])
    expect($inboxUnreadCount.get()).toBe(1)
    expect($activeGatewayProfile.get()).toBe('default')

    $activeConnectionId.set('remote')
    expect(isCurrentInboxItem(work)).toBe(false)
    await markInboxItemRead(work, false)
    expect(requestGatewayForAgent).toHaveBeenCalledTimes(4)
  })

  it('drops data and filter choices on permission loss without hiding successful siblings', async () => {
    $profilesByConnection.set(new Map([['local', roster('default', 'work')]]))
    serveList([item('a')])
    serveList([item('b')])
    await refreshInbox()
    const old = $inboxItems.get()[1]
    serveList([item('a')])
    requestGatewayForAgent.mockRejectedValueOnce(
      new JsonRpcGatewayError('refused', { code: 4001, data: { reason: 'permission_denied' } })
    )
    await refreshInbox()

    expect($inboxAvailable.get()).toBe(true)
    expect($inboxPartial.get()).toBe(true)
    expect($inboxProfiles.get()).toEqual(['default'])
    expect($inboxItems.get().map(row => row.session_id)).toEqual(['a'])
    expect(isCurrentInboxItem(old)).toBe(false)

    serveList([item('a')])
    serveList([item('b')])
    await refreshInbox()
    expect($inboxPartial.get()).toBe(false)
    expect(notify).not.toHaveBeenCalled()
  })

  it('bounds concurrent lists while still visiting every profile', async () => {
    const names = ['default', 'a', 'b', 'c', 'd', 'e', 'f']
    $profilesByConnection.set(new Map([['local', roster(...names)]]))
    let active = 0
    let peak = 0
    requestGatewayForAgent.mockImplementation(async (_source, profile) => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--

      return { items: [item(profile)], unread_count: 1 }
    })
    await refreshInbox()

    expect(peak).toBeLessThanOrEqual(4)
    expect($inboxProfiles.get()).toEqual(names)
    expect($inboxUnreadCount.get()).toBe(names.length)
  })

  it('does not count a pinned SSH profile once per alias', async () => {
    $activeConnectionId.set('server')
    $connectionsRegistry.set({
      version: 1,
      primary: 'server',
      secureTokenStorage: true,
      connections: [
        { id: 'server', kind: 'ssh', label: 'Server', remoteProfile: 'default', tokenSet: false, tokenPreview: null }
      ]
    })
    $profilesByConnection.set(new Map([['server', roster('default', 'work')]]))
    serveList([item('a')])
    await refreshInbox()

    expect(requestGatewayForAgent).toHaveBeenCalledTimes(1)
    expect($inboxUnreadCount.get()).toBe(1)
  })

  it('retires a repointed source before redial, including late results and reused session ids', async () => {
    type Listener = Parameters<NonNullable<NonNullable<Window['hermesDesktop']['connections']>['onChanged']>>[0]
    let change!: Listener
    const off = vi.fn()
    vi.stubGlobal('window', {
      hermesDesktop: {
        connections: {
          onChanged: (listener: Listener) => {
            change = listener
            return off
          }
        }
      }
    })
    const source = (remoteProfile: string, label = 'Server') =>
      $connectionsRegistry.set({
        version: 1,
        primary: 'server',
        secureTokenStorage: true,
        connections: [{ id: 'server', kind: 'ssh', label, remoteProfile, tokenSet: false, tokenPreview: null }]
      })
    const gateway = { connectionState: 'open' }
    gatewayRouteState.mockReturnValue({ gateway, open: true })
    $activeConnectionId.set('server')
    source('old')
    serveList([item('same')])
    await refreshInbox()

    const old = $inboxItems.get()[0]
    let release!: () => void
    requestGatewayForAgent.mockImplementationOnce(
      () => new Promise(resolve => (release = () => resolve({ items: [item('late')], unread_count: 1 })))
    )
    const stop = watchInbox()
    try {
      change({ connectionId: 'server', reason: 'saved' })
      change({ connectionId: 'other', reason: 'updated' })
      source('old', 'Renamed')
      expect(isCurrentInboxItem(old)).toBe(true)
      change({ connectionId: 'server', reason: 'updated' })
      expect($inboxItems.get()).toEqual([])
      expect($inboxUnreadCount.get()).toBe(0)
      expect(isCurrentInboxItem(old)).toBe(false)

      source('new')
      const stale = refreshInbox()
      release()
      await stale
      expect(requestGatewayForAgent).toHaveBeenCalledTimes(2)
      expect($inboxItems.get()).toEqual([])
      expect(notify).not.toHaveBeenCalled()

      // The old foreground socket was leased through the edit.
      gateway.connectionState = 'closed'
      gatewayRouteState.mockReturnValue({ gateway: null, open: false })
      noteGatewaySocketState()
      expect(requestGatewayForAgent).toHaveBeenCalledTimes(2)
      serveList([item('same', { preview: 'new result' })])
      gatewayRouteState.mockReturnValue({ gateway: { connectionState: 'open' }, open: true })
      noteGatewaySocketState()
      await vi.waitFor(() => expect($inboxItems.get()[0]?.preview).toBe('new result'))
      expect(notify).not.toHaveBeenCalled()
      expect(isCurrentInboxItem(old)).toBe(false)
      expect(isCurrentInboxItem($inboxItems.get()[0])).toBe(true)
      await markInboxItemRead(old)
      expect(requestGatewayForAgent).toHaveBeenCalledTimes(3)

      change({ connectionId: 'server', reason: 'removed' })
      await refreshInbox()
      expect($inboxItems.get()).toEqual([])
      expect(requestGatewayForAgent).toHaveBeenCalledTimes(3)

      change({ connectionId: 'server', reason: 'saved' })
      serveList([item('readded')])
      source('readded')
      await vi.waitFor(() => expect($inboxItems.get()[0]?.session_id).toBe('readded'))
      expect(isCurrentInboxItem(old)).toBe(false)
    } finally {
      stop()
      vi.unstubAllGlobals()
    }
    expect(off).toHaveBeenCalledTimes(1)
  })

  it('coalesces and routes sibling notices, and drops a removed owner before its late response', async () => {
    vi.useFakeTimers()
    $profilesByConnection.set(new Map([['local', roster('default', 'work')]]))
    $changeEventsAvailable.set(true)
    serveList([item('a')])
    serveList([item('b')])
    const stop = watchInbox()
    try {
      await vi.advanceTimersByTimeAsync(0)
      const work = $inboxItems.get().find(row => row.profile === 'work')!
      let resolve!: (v: unknown) => void
      requestGatewayForAgent.mockImplementationOnce(() => new Promise(done => (resolve = done)))
      notifySessionsChanged({ profiles: ['work'] }, { connectionId: 'local' })
      notifySessionsChanged({ profiles: ['work'] }, { connectionId: 'local' })
      notifySessionsChanged({ profiles: ['default'] }, { connectionId: 'elsewhere' })
      await vi.advanceTimersByTimeAsync(1_500)

      expect(requestGatewayForAgent).toHaveBeenCalledTimes(3)
      expect(requestGatewayForAgent).toHaveBeenLastCalledWith('local', 'work', 'inbox.list', { limit: 200 })
      serveList([item('a')])
      $profilesByConnection.set(new Map([['local', roster('default')]]))
      expect(isCurrentInboxItem(work)).toBe(false)
      resolve({ items: [item('old')], unread_count: 1 })
      await vi.advanceTimersByTimeAsync(0)
      expect($inboxItems.get().map(row => row.session_id)).toEqual(['a'])
      expect(notify).not.toHaveBeenCalled()
    } finally {
      stop()
      vi.useRealTimers()
    }
  })
})
