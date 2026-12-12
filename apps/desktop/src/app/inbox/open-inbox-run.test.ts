// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

import { $connectionsRegistry } from '@/store/connection-registry-state'
import * as Gateway from '@/store/gateway'
import { isCurrentInboxItem, type OwnedInboxItem } from '@/store/inbox'
import { clearNotifications } from '@/store/notifications'
import { $cronRunReadOnlyVerdicts, hasCronRunVerdict, isCronRunReadOnly } from '@/store/read-only-transcript'
import {
  $sessionResumeRequest,
  _resetSessionOwnerHintsForTests,
  getSessionOwnerHint,
  setSelectedStoredSessionId,
  setSessionOwnerHint
} from '@/store/session'
import { requestForSessionProfile } from '@/store/session-request-router'
import { $shellChoice } from '@/store/shell-variant'

import { sessionRoute } from '../routes'
import { resolveSessionOwner } from '../session/hooks/use-session-actions/utils'

import { openInboxRun } from './open-inbox-run'

vi.mock('@/store/inbox', () => ({ isCurrentInboxItem: vi.fn(() => true) }))

const item: OwnedInboxItem = {
  connectionId: 'remote',
  delivered_at: 1_800_000_000,
  job_id: 'job-1',
  job_name: 'Standup',
  preview: 'Ready',
  profile: 'B',
  running: false,
  session_id: 'local-run-1',
  unread: true
}

afterEach(() => {
  vi.restoreAllMocks()
  $connectionsRegistry.set(null)
  setSelectedStoredSessionId(null)
  $sessionResumeRequest.set(null)
  _resetSessionOwnerHintsForTests({ storage: true })
  $cronRunReadOnlyVerdicts.set(new Map())
  $shellChoice.set(null)
  clearNotifications()
})

it('resumes the original run and routes the first reply to its exact owner', async () => {
  const navigate = vi.fn()
  const owner = { connectionId: 'remote', profile: 'B' }

  expect(openInboxRun(item, navigate)).toBe(true)
  expect(navigate).toHaveBeenCalledWith(sessionRoute(item.session_id, owner))
  expect($sessionResumeRequest.get()).toMatchObject({ ownerRoute: owner, sessionId: item.session_id })
  expect(getSessionOwnerHint(item.session_id)).toMatchObject(owner)
  expect(isCronRunReadOnly(item.session_id)).toBe(false)

  const ambient = vi.fn()
  const send = vi.spyOn(Gateway, 'requestGatewayForAgent').mockResolvedValue({ status: 'complete' })
  vi.spyOn(Gateway, 'retainGatewayForSessionTurn').mockResolvedValue(vi.fn())
  const params = { session_id: item.session_id, prompt: 'What changed?' }
  await requestForSessionProfile(await resolveSessionOwner(item.session_id), ambient, 'prompt.submit', params)
  expect(send).toHaveBeenCalledWith('remote', 'B', 'prompt.submit', params)
  expect(ambient).not.toHaveBeenCalled()
})

it('retains the SSH route but resumes its backend profile rather than the desktop alias', () => {
  $connectionsRegistry.set({
    connections: [
      { id: 'remote', kind: 'ssh', label: 'Box', remoteProfile: 'default', tokenPreview: null, tokenSet: false }
    ],
    primary: 'remote',
    secureTokenStorage: true,
    version: 1
  })
  const owner = { connectionId: 'remote', profile: 'B', targetProfile: 'default' }
  const navigate = vi.fn()

  expect(openInboxRun(item, navigate)).toBe(true)
  expect($sessionResumeRequest.get()?.ownerRoute).toEqual(owner)
  expect(navigate).toHaveBeenCalledWith(sessionRoute(item.session_id, owner))
})

it.each([true, false])('rejects an open same-ID chat of another owner (redesign: %s)', redesign => {
  $shellChoice.set(redesign)
  const owner = { connectionId: 'remote', profile: 'A' }
  setSelectedStoredSessionId(item.session_id)
  setSessionOwnerHint(item.session_id, owner)
  const navigate = vi.fn()

  expect(openInboxRun(item, navigate)).toBe(false)
  expect(navigate).not.toHaveBeenCalled()
  expect($sessionResumeRequest.get()).toBeNull()
  expect(getSessionOwnerHint(item.session_id)).toMatchObject(owner)
  expect(hasCronRunVerdict(item.session_id)).toBe(false)
})

it('does not open a stale result after switching connections', () => {
  vi.mocked(isCurrentInboxItem).mockReturnValueOnce(false)
  expect(openInboxRun(item, vi.fn())).toBe(false)
  expect($sessionResumeRequest.get()).toBeNull()
  expect(hasCronRunVerdict(item.session_id)).toBe(false)
})

it('keeps legacy primary runs on their ambient gateway and running results read-only', () => {
  setSessionOwnerHint(item.session_id, { connectionId: 'old', profile: 'B' })
  const navigate = vi.fn()

  expect(openInboxRun({ ...item, connectionId: null, running: true }, navigate)).toBe(true)
  expect(navigate).toHaveBeenCalledWith(sessionRoute(item.session_id))
  expect($sessionResumeRequest.get()?.ownerRoute).toBeUndefined()
  expect(getSessionOwnerHint(item.session_id)).toBeUndefined()
  expect(isCronRunReadOnly(item.session_id)).toBe(true)
})
