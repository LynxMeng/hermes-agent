import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { installBrowserDesktopBridge } from '@/lib/browser-desktop-bridge'
import { $botMeta } from '@/plugins/hermes-bots/data'
import { $fleetRoster } from '@/store/fleet-roster'
import { $profiles } from '@/store/profile'

import { useSimplifiedAgents } from './use-simplified-agents'

it('names each Webapp default agent from its own gateway without changing its route', async () => {
  const connections = [
    { id: 'local', kind: 'local', label: 'Hub' },
    { id: 'alpha', kind: 'remote', label: 'Alpha', url: 'https://alpha.example' },
    { id: 'beta', kind: 'remote', label: 'Beta', url: 'https://beta.example' }
  ]
  const ui = { 'hermes-bots': { sectionId: 'work' } }
  const beta = { name: 'default', display_name: 'Builder', bot_title: ' Night Shift ' }
  const inventories: Record<string, unknown[]> = {
    '/api/profiles': [{ name: 'default', display_name: 'Home' }],
    '/api/relay/alpha/api/profiles': [
      {
        name: 'default',
        display_name: ' Project Boss ',
        bot_title: '',
        description: ' Lead ',
        ui_meta: ui,
        path: '/private'
      },
      { name: 'parked', display_name: 'Offline' }
    ],
    '/api/relay/beta/api/profiles': [beta]
  }
  const reads: [string, boolean][] = []
  vi.stubGlobal('__HERMES_AUTH_REQUIRED__', true)
  vi.stubGlobal('__HERMES_UI_SURFACE__', 'webapp')
  vi.stubGlobal('fetch', async (url: URL, init?: RequestInit) => {
    const path = url.pathname

    if (path === '/api/gateway-connections') {
      return Response.json({ connections, primary: 'local', version: 2 })
    }

    if (inventories[path]) {
      reads.push([path, new Headers(init?.headers).get('X-Hermes-Background') === '1'])

      return Response.json({ profiles: inventories[path] })
    }

    return Response.json(path.endsWith('/api/status') ? { gateway_shared_with: [] } : { current: 'default' })
  })

  expect(installBrowserDesktopBridge()).toBe(true)
  const desktop = window.hermesDesktop
  const [roster, routes] = await Promise.all([
    desktop.getAgentRoster!(),
    desktop.getProfileRoutes!(['default', 'parked'])
  ])
  expect(reads).toEqual([
    ['/api/profiles', false],
    ['/api/relay/alpha/api/profiles', true],
    ['/api/relay/beta/api/profiles', true]
  ])
  expect(routes).toEqual([{ connectionId: 'local', mode: 'local', profile: 'default', targetProfile: 'default' }])
  expect(roster.agents.find(agent => agent.profile === 'parked')).toMatchObject({
    connectionId: 'alpha',
    reachable: false
  })
  const defaults = roster.agents.filter(agent => agent.profile === 'default')
  expect(defaults.map(agent => [agent.connectionId, agent.handle, agent.targetProfile])).toEqual([
    ['local', 'hermes', 'default'],
    ['alpha', 'default', 'default'],
    ['beta', 'default', 'default']
  ])

  // Before the active profile list arrives, even the hub's name comes from this roster.
  $profiles.set([])
  $fleetRoster.set(roster)
  const { result } = renderHook(() => useSimplifiedAgents([]))
  const label = (id: string) =>
    result.current.agents.find(agent => agent.connectionId === id && agent.profile === 'default')?.label

  expect(['local', 'alpha', 'beta'].map(label)).toEqual(['Home', 'Project Boss', 'Night Shift'])
  expect(defaults[1].profileMetadata).toEqual({
    display_name: 'Project Boss',
    title: '',
    description: 'Lead',
    ui_meta: ui
  })

  act(() => $botMeta.set({ 'alpha::default': { title: 'My override' } }))
  beta.bot_title = ''
  const refreshed = await desktop.getAgentRoster!()
  act(() => $fleetRoster.set(refreshed))
  expect(['local', 'alpha', 'beta'].map(label)).toEqual(['Home', 'My override', 'Builder'])
})
