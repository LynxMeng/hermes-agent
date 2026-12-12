/**
 * Scheduled-job runs on the active connection. Discovery gives us candidates,
 * not access: only an owner's successful inbox.list contributes rows or a
 * filter choice. The gateway owns the session watermark and continuation.
 */
import { jsonRpcErrorReason } from '@hermes/shared'
import { atom } from 'nanostores'

import { INBOX_ROUTE } from '@/app/routes'
import type { DesktopConnectionsRegistry } from '@/global'
import type { HermesGateway } from '@/hermes'
import { translateNow } from '@/i18n'
import { isMissingRpcMethod } from '@/lib/gateway-rpc'
import { $connectionsRegistry, sshRemoteProfile } from '@/store/connection-registry-state'
import { $activeConnectionId } from '@/store/connections'
import { gatewayRouteState, requestGatewayForAgent } from '@/store/gateway'
import { $gatewaySocketStates } from '@/store/gateway-socket-states'
import { recordIaAction } from '@/store/ia-metrics'
import {
  $changeEventsAvailable,
  $sessionsChangeTick,
  sessionsChangeNoticeForTick,
  sessionsNoticeMatchesOwner
} from '@/store/live-sync'
import { dispatchNativeNotification } from '@/store/native-notifications'
import { notify } from '@/store/notifications'
import { $activeGatewayProfile, $profilesByConnection } from '@/store/profile'
import { $gatewayState } from '@/store/session'

import { connectionTargetKey } from '../../electron/connection-target'

export interface InboxItem {
  session_id: string
  job_id: string
  job_name: string
  /** Unix seconds. */
  delivered_at: number
  preview: string
  unread: boolean
  running: boolean
}

interface InboxOwner {
  connectionId: null | string
  profile: string
}

export interface OwnedInboxItem extends InboxItem, InboxOwner {}

interface InboxListResponse {
  items: InboxItem[]
  unread_count: number
}

// One full server window PER owner: the unread count covers those same
// 200 runs (gateway/session_inbox.py). Never truncate the merged view.
const INBOX_LIST_LIMIT = 200
const MAX_CONCURRENT_LISTS = 4
const TICK_COALESCE_MS = 1_500
const BACKSTOP_POLL_MS = 60_000

export const $inboxItems = atom<OwnedInboxItem[]>([])
export const $inboxProfiles = atom<string[]>([])
export const $inboxUnreadCount = atom(0)
export const $inboxAvailable = atom(false)
export const $inboxLoaded = atom(false)
export const $inboxLoadError = atom(false)
export const $inboxPartial = atom(false)

interface OwnerState extends InboxOwner {
  target: null | string
  items: null | OwnedInboxItem[]
  error: 'missing' | 'failed' | null
  /** Finished runs already seen. The first list per owner is a silent baseline. */
  settled: null | Set<string>
  writes: Map<string, { unread: boolean; acknowledged: boolean }>
}

// One current connection. Replacing a state object invalidates its late RPCs,
// even on a round trip back to an identically named owner.
const owners = new Map<string, OwnerState>()
const rowOwners = new WeakMap<OwnedInboxItem, OwnerState>()
const queued = new Set<OwnerState>()
let invalidated: {
  connectionId: string
  removed: boolean
  registry: DesktopConnectionsRegistry | null
  sockets: Set<HermesGateway>
} | null = null
let inFlight: null | Promise<void> = null
let announces = true

function targetFor(connectionId: null | string) {
  const entry = $connectionsRegistry.get()?.connections.find(row => row.id === connectionId)

  return entry ? connectionTargetKey(entry) : null
}

function current(owner: OwnerState): boolean {
  return (
    owners.get(owner.profile) === owner &&
    owner.connectionId === $activeConnectionId.get() &&
    owner.target === targetFor(owner.connectionId)
  )
}

export function isCurrentInboxItem(item: OwnedInboxItem): boolean {
  // A replacement endpoint may reuse both the profile and the session id.
  const owner = rowOwners.get(item)

  return (
    !!owner &&
    current(owner) &&
    owner.connectionId === item.connectionId &&
    !!owner.items?.some(row => row.session_id === item.session_id)
  )
}

function publish() {
  const loaded = [...owners.values()].filter(owner => owner.items !== null)
  const failed = [...owners.values()].some(owner => owner.error === 'failed')
  const items = loaded.flatMap(owner => owner.items ?? []).sort((a, b) => b.delivered_at - a.delivered_at)

  for (const item of items) {
    rowOwners.set(item, owners.get(item.profile)!)
  }
  $inboxItems.set(items)
  $inboxProfiles.set(loaded.map(owner => owner.profile))
  $inboxUnreadCount.set(items.filter(item => item.unread).length)
  $inboxAvailable.set(loaded.length > 0)
  $inboxLoaded.set(loaded.length > 0)
  $inboxLoadError.set(!loaded.length && failed)
  $inboxPartial.set(loaded.length > 0 && [...owners.values()].some(owner => owner.error))
}

// A material edit can leave old sockets alive until their request/foreground
// leases drain. Never re-list on one of them, even on a manual refresh.
function awaitingRedial(connectionId: null | string, active: string): boolean {
  if (!invalidated || invalidated.connectionId !== connectionId) {
    return false
  }
  if (invalidated.removed) {
    return true
  }

  for (const socket of invalidated.sockets) {
    if (socket.connectionState !== 'open') {
      invalidated.sockets.delete(socket)
    }
  }
  if (
    invalidated.sockets.size ||
    (invalidated.registry && invalidated.registry === $connectionsRegistry.get()) ||
    !gatewayRouteState(connectionId, active).open
  ) {
    return true
  }

  invalidated = null

  return false
}

function syncOwners(): boolean {
  const connectionId = $activeConnectionId.get()
  const active = $activeGatewayProfile.get()
  const target = targetFor(connectionId)
  const missing = connectionId && connectionId !== 'local' && $connectionsRegistry.get() && !target
  const profiles = new Set(missing || awaitingRedial(connectionId, active) ? [] : [active])

  // A legacy (unnamed) source cannot be pinned. A managed SSH remoteProfile
  // maps every Desktop alias to ONE backend: never count that inbox twice.
  if (profiles.size && connectionId && (connectionId === 'local' || sshRemoteProfile(connectionId) === null)) {
    for (const { name } of $profilesByConnection.get().get(connectionId) ?? []) {
      if (name.trim()) {
        profiles.add(name.trim())
      }
    }
  }

  let changed = false
  for (const [key, owner] of owners) {
    if (owner.connectionId !== connectionId || owner.target !== target || !profiles.has(key)) {
      owners.delete(key)
      queued.delete(owner)
      changed = true
    }
  }
  for (const profile of profiles) {
    if (!owners.has(profile)) {
      owners.set(profile, { connectionId, profile, target, items: null, error: null, settled: null, writes: new Map() })
      changed = true
    }
  }
  if (changed) {
    publish()
  }

  return changed
}

function announce(fresh: OwnedInboxItem[]): void {
  if (!announces || !fresh.length) {
    return
  }

  const [first] = fresh
  const single = fresh.length === 1
  const title = single ? first.job_name : translateNow('inbox.newResultsTitle', fresh.length)
  const body = single ? first.preview || translateNow('inbox.noPreview') : translateNow('inbox.newResultsBody')

  notify({ icon: 'inbox', kind: 'info', message: body, title })
  dispatchNativeNotification({
    activate: INBOX_ROUTE,
    body,
    global: true,
    kind: 'inbox',
    tag: single ? `inbox:${JSON.stringify([first.connectionId, first.profile, first.session_id])}` : 'inbox',
    title
  })
}

async function fetchOwner(owner: OwnerState): Promise<OwnedInboxItem[]> {
  const { connectionId, profile } = owner

  // A list STARTED after an ack is authoritative (including another client's
  // changes). A list crossing a write must not repaint the old watermark.
  for (const [id, write] of owner.writes) {
    if (write.acknowledged) {
      owner.writes.delete(id)
    }
  }

  let response: InboxListResponse
  try {
    response = await requestGatewayForAgent<InboxListResponse>(connectionId, profile, 'inbox.list', {
      limit: INBOX_LIST_LIMIT
    })
    if (!Array.isArray(response?.items)) {
      throw new Error('Invalid inbox.list response')
    }
  } catch (error) {
    if (current(owner)) {
      const missing = isMissingRpcMethod(error)
      owner.error = missing ? 'missing' : 'failed'
      // Keep a transiently disconnected owner's cache, never a revoked one.
      const reason = String(jsonRpcErrorReason(error) ?? error)
      if (missing || /permission_denied|profile_mismatch|unauthorized|forbidden|\b40[13]\b/i.test(reason)) {
        owner.items = null
        owner.settled = null
        owner.writes.clear()
      }
    }

    return []
  }

  if (!current(owner)) {
    return []
  }

  owner.error = null
  owner.items = (response.items ?? []).map(item => ({
    ...item,
    connectionId,
    profile,
    unread: owner.writes.get(item.session_id)?.unread ?? item.unread
  }))

  const finished = owner.items.filter(item => !item.running)
  const previous = owner.settled
  if (announces && previous?.size === 0 && finished.length) {
    recordIaAction('ia.first_result.proactive', 'state')
  }

  owner.settled = new Set([...(previous ?? []), ...finished.map(item => item.session_id)])

  return previous ? finished.filter(item => item.unread && !previous.has(item.session_id)) : []
}

// Coalesce a burst by owner. A finite batch drains before another starts, so
// one busy owner cannot starve its siblings or cause unbounded parallel dials.
function refreshOwners(targets: Iterable<OwnerState>): Promise<void> {
  for (const owner of targets) {
    if (current(owner)) {
      queued.add(owner)
    }
  }
  if (inFlight) {
    return inFlight
  }

  if (!queued.size) {
    return Promise.resolve()
  }

  inFlight = (async () => {
    try {
      while (queued.size) {
        const batch = [...queued]
        queued.clear()
        const fresh = new Map<OwnerState, OwnedInboxItem[]>()
        let next = 0
        const worker = async () => {
          while (next < batch.length) {
            const owner = batch[next++]
            if (current(owner)) {
              fresh.set(owner, await fetchOwner(owner))
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_LISTS, batch.length) }, worker))
        publish()
        announce([...fresh].flatMap(([owner, items]) => (current(owner) ? items : [])))
      }
    } finally {
      inFlight = null
    }
  })()

  return inFlight
}

export function refreshInbox(): Promise<void> {
  syncOwners()

  return refreshOwners(owners.values())
}

/** Optimistic read of the original owner's session, never the active chat. */
export async function markInboxItemRead(item: OwnedInboxItem, read = true): Promise<void> {
  const { profile, connectionId, session_id: id } = item
  const owner = rowOwners.get(item)
  const row = owner?.items?.find(entry => entry.session_id === id)

  if (!owner || !row || !current(owner) || row.unread === !read) {
    return
  }

  const write = { unread: !read, acknowledged: false }
  const paint = (unread: boolean) => {
    owner.items = owner.items?.map(entry => (entry.session_id === id ? { ...entry, unread } : entry)) ?? null
    publish()
  }

  owner.writes.set(id, write)
  paint(!read)

  try {
    await requestGatewayForAgent(connectionId, profile, 'inbox.read', { read, session_id: id })
    write.acknowledged = true
  } catch (error) {
    if (current(owner) && owner.writes.get(id) === write) {
      owner.writes.delete(id)
      paint(read)
      throw error
    }
  }
}

export function watchInbox({ announce: raiseAlerts = true }: { announce?: boolean } = {}): () => void {
  announces = raiseAlerts
  const dirty = new Set<OwnerState>()
  let tickTimer: null | ReturnType<typeof setTimeout> = null
  let pollTimer: null | ReturnType<typeof setInterval> = null

  const open = () => $gatewayState.get() === 'open'

  const refreshIfOpen = () => {
    if (open()) {
      void refreshInbox()
    }
  }

  const syncPoll = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    // The foreground socket's push capability does not guarantee notifications
    // from independently routed siblings. Keep a slow backstop in that case.
    if (open() && (!$changeEventsAvailable.get() || owners.size > 1)) {
      pollTimer = setInterval(refreshIfOpen, BACKSTOP_POLL_MS)
    }
  }

  const onTick = (tick: number) => {
    const notice = sessionsChangeNoticeForTick(tick)
    for (const owner of owners.values()) {
      const backend = owner.connectionId && sshRemoteProfile(owner.connectionId)
      if (
        sessionsNoticeMatchesOwner(notice, owner.connectionId, owner.profile) ||
        (backend && sessionsNoticeMatchesOwner(notice, owner.connectionId, backend))
      ) {
        dirty.add(owner)
      }
    }
    if (dirty.size && tickTimer === null) {
      tickTimer = setTimeout(() => {
        tickTimer = null
        if (open()) {
          void refreshOwners(dirty)
        }
        dirty.clear()
      }, TICK_COALESCE_MS)
    }
  }

  const onScopeOrState = () => {
    syncOwners()
    syncPoll()
    refreshIfOpen()
  }

  const onRoster = () => {
    if (syncOwners()) {
      syncPoll()
      refreshIfOpen()
    }
  }

  // An id survives a target/credential edit. A 'saved' push (create/rename)
  // is not a redial and must not throw away the notification baseline.
  const offConnections = globalThis.window?.hermesDesktop?.connections?.onChanged?.(({ connectionId, reason }) => {
    // Re-adding a removed connection may reuse its id.
    if (reason === 'saved' && invalidated?.removed && invalidated.connectionId === connectionId) {
      invalidated = null
    }
    if (reason === 'saved' || connectionId !== $activeConnectionId.get()) {
      return
    }
    const removed = reason === 'removed'
    const sockets = new Set<HermesGateway>()
    if (!removed) {
      for (const profile of [...owners.keys(), $activeGatewayProfile.get()]) {
        const { gateway } = gatewayRouteState(connectionId, profile)
        if (gateway) {
          sockets.add(gateway)
        }
      }
    }
    invalidated = { connectionId, removed, registry: removed ? null : $connectionsRegistry.get(), sockets }
    onRoster()
  })

  const unsubscribers = [
    $gatewaySocketStates.listen(() => {
      if (invalidated && !invalidated.removed) {
        onRoster()
      }
    }),
    $gatewayState.listen(onScopeOrState),
    $activeGatewayProfile.listen(onRoster),
    $activeConnectionId.listen(onScopeOrState),
    $profilesByConnection.listen(onRoster),
    $connectionsRegistry.listen(onRoster),
    $changeEventsAvailable.listen(syncPoll),
    $sessionsChangeTick.listen(onTick)
  ]

  onScopeOrState()

  return () => {
    offConnections?.()
    unsubscribers.forEach(unsubscribe => unsubscribe())

    if (tickTimer !== null) {
      clearTimeout(tickTimer)
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer)
    }
  }
}

export function _resetInboxForTests(): void {
  owners.clear()
  queued.clear()
  inFlight = null
  invalidated = null
  announces = true
  publish()
}
