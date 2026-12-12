import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { atom } from 'nanostores'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import * as Gateway from '@/store/gateway'
import { _resetInboxForTests } from '@/store/inbox'
import { $activeGatewayProfile, $profiles, $profilesByConnection } from '@/store/profile'
import { $cronRunReadOnlyVerdicts } from '@/store/read-only-transcript'
import {
  $activeSessionId,
  $connection,
  $sessionResumeRequest,
  _resetSessionOwnerHintsForTests,
  getSessionOwnerHint
} from '@/store/session'
import { providePortalPresentation } from '@/store/shell-presentation'
import { $shellChoice } from '@/store/shell-variant'
import type { ProfileInfo } from '@/types/hermes'

import { InboxNavBadge } from '../chat/sidebar/inbox-nav-badge'
import { CRON_ROUTE } from '../routes'

import { InboxView } from './index'

// The gateway answers `inbox.list` with nothing filed by default; individual tests may override.
vi.mock('@/store/gateway', async importActual => ({
  ...(await importActual<typeof Gateway>()),
  requestGatewayForAgent: vi.fn(async () => ({ items: [], unread_count: 0 }))
}))

afterEach(() => {
  cleanup()
  providePortalPresentation(atom(false))
  $shellChoice.set(null)
  _resetInboxForTests()
  $connection.set(null)
  $profiles.set([])
  $profilesByConnection.set(new Map())
  $activeSessionId.set(null)
  $sessionResumeRequest.set(null)
  _resetSessionOwnerHintsForTests({ storage: true })
  $cronRunReadOnlyVerdicts.set(new Map())
  vi.mocked(Gateway.requestGatewayForAgent).mockReset().mockResolvedValue({ items: [], unread_count: 0 })
})

function Where() {
  return <output aria-label="path">{useLocation().pathname}</output>
}

async function renderInbox(redesign: boolean) {
  // The shell leaf drives wording; $shellChoice drives which page (and DOM) the component renders.
  providePortalPresentation(atom(redesign))
  $shellChoice.set(redesign)
  render(
    <MemoryRouter initialEntries={['/inbox']}>
      <I18nProvider configClient={null} initialLocale="en">
        <InboxNavBadge />
        <InboxView />
        <Where />
      </I18nProvider>
    </MemoryRouter>
  )
  await act(async () => {})
}

it('says which routine results land here and where to check the rest', async () => {
  await renderInbox(true)

  expect(screen.getByRole('heading', { level: 1, name: 'Inbox' })).toBeTruthy()
  expect(screen.getByText('No results yet')).toBeTruthy()
  expect(
    screen.getByText(
      "This Inbox shows results that routines send here. Check a routine's delivery settings and recent runs in Routines."
    )
  ).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Routines' }))
  expect(screen.getByLabelText('path').textContent).toBe(CRON_ROUTE)
})

it('gives the classic shell the same correction in its own words', async () => {
  await renderInbox(false)

  expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
  expect(
    screen.getByText(
      "This Inbox shows results that scheduled jobs send here. Check a job's delivery settings and recent runs in Scheduled jobs."
    )
  ).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Scheduled jobs' })).toBeTruthy()
})

it('renders each inbox item on the shared card surface with unread status and preview', async () => {
  vi.mocked(Gateway.requestGatewayForAgent).mockResolvedValueOnce({
    items: [
      {
        delivered_at: 1_800_000_000,
        job_id: 'job-1',
        job_name: 'Morning Release Watch',
        preview: 'Checked release assets and open PRs.',
        running: false,
        session_id: 'run-1',
        unread: true
      },
      {
        delivered_at: 1_799_990_000,
        job_id: 'job-2',
        job_name: 'Nightly CI Digest',
        preview: 'Desktop and gateway suites passed.',
        running: true,
        session_id: 'run-2',
        unread: false
      }
    ],
    unread_count: 1
  })

  await renderInbox(true)

  const rows = screen.getAllByRole('button').filter(el => el.getAttribute('data-slot') === 'row-button')
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row.className).toContain('bg-(--ui-bg-card)')
    expect(row.className).toContain('rounded-(--portal-radius-settings-card,var(--radius-xl))')
  }

  expect(screen.getByRole('status', { name: 'Unread' })).toBeTruthy()
  expect(screen.getByText('Morning Release Watch')).toBeTruthy()
  expect(screen.getByText('Checked release assets and open PRs.')).toBeTruthy()
  expect(screen.getByText('Running')).toBeTruthy()
})

function serveAgents(offline = false) {
  const agents = [{ name: 'default' }, { display_name: 'Research', name: 'work' }] as ProfileInfo[]
  $connection.set({ connectionId: 'local', mode: 'local' } as never)
  $profiles.set(agents)
  $profilesByConnection.set(new Map([['local', agents]]))
  $activeGatewayProfile.set('default')
  $activeSessionId.set('chat-a')

  vi.mocked(Gateway.requestGatewayForAgent).mockImplementation(async (_, profile, method) => {
    if (method === 'inbox.read') {
      return { session_id: 'run-work', unread: false }
    }

    if (offline && profile === 'work') {
      throw new Error('offline')
    }

    return {
      items: [
        {
          delivered_at: profile === 'work' ? 200 : 100,
          job_id: 'same-job',
          job_name: profile === 'work' ? 'Weekly digest' : 'Morning briefing',
          preview: 'Ready',
          running: false,
          session_id: `run-${profile}`,
          unread: true
        }
      ],
      unread_count: 1
    }
  })
}

async function filterBy(name: string) {
  // Radix scrolls the selected option into view; jsdom has no layout.
  HTMLElement.prototype.scrollIntoView ??= () => undefined
  fireEvent.click(screen.getByRole('combobox', { name: 'Agent' }))
  fireEvent.click(await screen.findByRole('option', { name }))
}

it.each([true, false])(
  'filters without switching chats and reads only the owning agent’s run (redesign: %s)',
  async redesign => {
    serveAgents()
    await renderInbox(redesign)

    expect(screen.getByRole('combobox', { name: 'Agent' }).textContent).toContain('All agents')
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('Research')).toBeTruthy()
    expect(within(rows[1]).getByText('Hermes')).toBeTruthy()
    expect(screen.getByRole('status', { name: '2 unread' }).textContent).toBe('2')

    await filterBy('Research')
    expect(screen.queryByText('Morning briefing')).toBeNull()
    expect(screen.getByText('1 unread')).toBeTruthy()
    expect(screen.getByRole('status', { name: '2 unread' })).toBeTruthy()
    expect($activeGatewayProfile.get()).toBe('default')
    expect($activeSessionId.get()).toBe('chat-a')
    expect($sessionResumeRequest.get()).toBeNull()
    expect(screen.getByLabelText('path').textContent).toBe('/inbox')

    fireEvent.click(screen.getByText('Weekly digest'))
    const owner = { connectionId: 'local', profile: 'work' }
    expect(Gateway.requestGatewayForAgent).toHaveBeenCalledWith('local', 'work', 'inbox.read', {
      read: true,
      session_id: 'run-work'
    })
    expect($sessionResumeRequest.get()).toMatchObject({ ownerRoute: owner, sessionId: 'run-work' })
    expect(getSessionOwnerHint('run-work')).toMatchObject(owner)
    expect($cronRunReadOnlyVerdicts.get().get('run-work')).toBe(false)
    expect(screen.getByText('0 unread')).toBeTruthy()

    await filterBy('All agents')
    expect(screen.getByRole('status', { name: '1 unread' }).textContent).toBe('1')
    const [work, home] = screen.getAllByRole('listitem')
    expect(within(work).getByText('Weekly digest')).toBeTruthy()
    expect(within(work).queryByRole('status', { name: 'Unread' })).toBeNull()
    expect(within(home).getByText('Morning briefing')).toBeTruthy()
    expect(within(home).getByRole('status', { name: 'Unread' })).toBeTruthy()
  }
)

it('keeps reachable results visible and reports a partial inbox when a sibling is offline', async () => {
  serveAgents(true)
  await renderInbox(true)

  expect(screen.getByText('Morning briefing')).toBeTruthy()
  expect(screen.getByText(/Results may be incomplete/)).toBeTruthy()
  expect(screen.getByRole('status', { name: '1 unread' })).toBeTruthy()
})
