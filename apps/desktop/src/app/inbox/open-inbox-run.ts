import { agentBackendProfile } from '@/store/fleet-roster'
import { type InboxItem, isCurrentInboxItem, type OwnedInboxItem } from '@/store/inbox'
import { forgetSessionOwnerHintsForSession, requestSessionResume } from '@/store/session'
import { canOpenSessionOwner } from '@/store/session-owner-open'
import { isSessionRemovalPending } from '@/store/session-removal'
import type { SessionInfo } from '@/types/hermes'

import { openCronRun } from '../cron/open-cron-run'
import { openSession, type OpenSessionNavigate } from '../open-session'

type InboxRun = Pick<SessionInfo, 'ended_at' | 'id' | 'last_active' | 'profile' | 'scheduler_owned' | 'source'>

/** A finished item is writable: the first reply continues it. A running item is
 *  view-only because the server can convert only a finished item. */
export function inboxRun(item: InboxItem, profile: string): InboxRun {
  return {
    ended_at: item.running ? null : item.delivered_at,
    id: item.session_id,
    last_active: item.delivered_at,
    profile,
    scheduler_owned: false,
    source: 'cron'
  }
}

/** Return false before touching the read watermark, cron verdict or resume
 *  hints if a stale row or a same-ID chat from another owner blocks the open. */
export function openInboxRun(item: OwnedInboxItem, navigate: OpenSessionNavigate): boolean {
  const id = item.session_id

  if (!id.trim() || !isCurrentInboxItem(item) || isSessionRemovalPending(id)) {
    return false
  }

  // Managed SSH can serve a Desktop alias as a different backend profile.
  const ownerRoute = item.connectionId
    ? {
        connectionId: item.connectionId,
        profile: item.profile,
        targetProfile: agentBackendProfile(item) ?? item.profile
      }
    : undefined

  if (!canOpenSessionOwner(id, ownerRoute, { crossProfile: true })) {
    return false
  }

  openCronRun(inboxRun(item, item.profile), sessionId => {
    if (!ownerRoute) {
      // Legacy primary connections without a registry ID list only the active profile.
      forgetSessionOwnerHintsForSession(sessionId)
    }

    requestSessionResume(sessionId, ownerRoute)
    openSession(sessionId, navigate, 'in-place', { ownerRoute, workspaceMode: 'sessions' })
  })

  return true
}
