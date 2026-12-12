import './inbox.css'

import { useStore } from '@nanostores/react'
import type * as React from 'react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'

import { TitlebarIcon } from '@/app/shell/titlebar-icon'
import { PageLoader } from '@/components/page-loader'
import { AgentMark } from '@/components/ui/agent-mark'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { ProfileGlyph } from '@/components/ui/profile-glyph'
import { RowButton } from '@/components/ui/row-button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { resolveProfileColor } from '@/lib/profile-color'
import { MINUTE, relativeTime } from '@/lib/time'
import { cn } from '@/lib/utils'
import { $activeConnectionId } from '@/store/connections'
import {
  $inboxItems,
  $inboxLoaded,
  $inboxLoadError,
  $inboxPartial,
  $inboxProfiles,
  $inboxUnreadCount,
  markInboxItemRead,
  type OwnedInboxItem,
  refreshInbox
} from '@/store/inbox'
import { notifyError } from '@/store/notifications'
import { $profileColors, $profiles, profileLabel } from '@/store/profile'
import { usePortalShell } from '@/store/shell-variant'

import { useRefreshHotkey } from '../hooks/use-refresh-hotkey'
import { PageSearchShell } from '../page-search-shell'
import { PageHeader } from '../redesign/page-header'
import { CRON_ROUTE } from '../routes'

import { openInboxRun } from './open-inbox-run'

export { inboxRun } from './open-inbox-run'

type InboxViewProps = React.ComponentProps<'section'>

const ALL_AGENTS = '*'

function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), MINUTE)

    return () => window.clearInterval(id)
  }, [])

  return now
}

// A filter belongs to this view on this connection, not the active chat.
export function InboxView(props: InboxViewProps) {
  const connectionId = useStore($activeConnectionId)

  return <ConnectionInbox key={connectionId} {...props} />
}

function ConnectionInbox(props: InboxViewProps) {
  const { locale, t } = useI18n()
  const navigate = useNavigate()
  const copy = t.inbox
  const allItems = useStore($inboxItems)
  const allUnread = useStore($inboxUnreadCount)
  const loaded = useStore($inboxLoaded)
  const loadError = useStore($inboxLoadError)
  const partial = useStore($inboxPartial)
  const owners = useStore($inboxProfiles)
  const profiles = useStore($profiles)
  const colors = useStore($profileColors)
  const labels = new Map(profiles.map(profile => [profile.name, profileLabel(profile)]))
  const ownerLabel = (name: string) => labels.get(name) ?? profileLabel({ name })
  const [filter, setFilter] = useState(ALL_AGENTS)
  const selected = owners.includes(filter) ? filter : ALL_AGENTS
  const items = selected === ALL_AGENTS ? allItems : allItems.filter(item => item.profile === selected)
  const unread = selected === ALL_AGENTS ? allUnread : items.filter(item => item.unread).length
  const now = useMinuteClock()
  const [refreshing, setRefreshing] = useState(false)

  const refresh = async () => {
    setRefreshing(true)

    try {
      await refreshInbox()
    } finally {
      setRefreshing(false)
    }
  }

  useRefreshHotkey(() => void refresh())

  useEffect(() => {
    void refreshInbox()
  }, [])

  const open = (item: OwnedInboxItem) => {
    if (openInboxRun(item, navigate) && item.unread) {
      markInboxItemRead(item).catch(error => notifyError(error, copy.markReadFailed))
    }
  }

  const portal = usePortalShell()

  const refreshControl = (
    <Tip label={refreshing ? copy.refreshing : copy.refresh}>
      <Button
        aria-label={refreshing ? copy.refreshing : copy.refresh}
        className="text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground"
        disabled={refreshing}
        onClick={() => void refresh()}
        size="icon-titlebar"
        variant="ghost"
      >
        {refreshing ? <TitlebarIcon name="loading" spinning /> : <TitlebarIcon name="refresh" />}
      </Button>
    </Tip>
  )

  const controls = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {loaded && (
        <>
          <Select disabled={!owners.length} onValueChange={setFilter} value={selected}>
            <SelectTrigger
              aria-label={t.commandCenter.agentLabel}
              className="max-w-44 min-w-0 text-xs [&>span:first-child]:truncate"
              size="sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value={ALL_AGENTS}>{t.commandCenter.allAgents}</SelectItem>
              {owners.map(name => (
                <SelectItem key={name} value={name}>
                  {ownerLabel(name)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span aria-live="polite" className="text-xs text-(--ui-text-secondary) tabular-nums">
            {copy.unreadCount(unread)}
          </span>
        </>
      )}
      {refreshControl}
    </div>
  )

  const body =
    (!loaded && loadError) || (partial && !items.length) ? (
      <div className="grid h-full place-items-center px-6">
        <ErrorState title={partial ? copy.partial : copy.loadFailed}>
          <Button disabled={refreshing} onClick={() => void refresh()} size="sm" variant="outline">
            {t.common.retry}
          </Button>
        </ErrorState>
      </div>
    ) : !loaded ? (
      <PageLoader label={copy.loading} />
    ) : items.length === 0 ? (
      // A page surface, like the sibling pages' empty states: the redesign caps the line width there.
      <div className="grid h-full place-items-center px-6" data-page-surface="">
        <EmptyState
          action={
            <Button onClick={() => navigate(CRON_ROUTE)} size="sm" variant="outline">
              {t.sidebar.nav.cron}
            </Button>
          }
          description={copy.emptyDesc}
          title={copy.emptyTitle}
        />
      </div>
    ) : (
      <div className="h-full overflow-y-auto [scrollbar-gutter:stable]">
        {partial && (
          <p className="mx-auto max-w-3xl px-3 pb-2 text-xs text-(--ui-text-secondary)" role="status">
            {copy.partial}
          </p>
        )}
        <ul className="mx-auto flex max-w-3xl flex-col gap-2 px-3 pt-1 pb-3">
          {items.map(item => (
            <li key={JSON.stringify([item.profile, item.session_id])}>
              <RowButton
                className="flex w-full items-start gap-2.5 rounded-(--portal-radius-settings-card,var(--radius-xl)) bg-(--ui-bg-card) px-4 py-3 text-left hover:bg-[image:linear-gradient(var(--portal-surface-row-hover,var(--chrome-action-hover)),var(--portal-surface-row-hover,var(--chrome-action-hover)))] focus-visible:bg-[image:linear-gradient(var(--portal-surface-row-hover,var(--chrome-action-hover)),var(--portal-surface-row-hover,var(--chrome-action-hover)))] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
                onClick={() => open(item)}
              >
                <span
                  aria-label={item.unread ? copy.unread : undefined}
                  className={cn(
                    'mt-1.5 size-1.5 shrink-0 rounded-full',
                    item.unread ? 'bg-(--ui-success)' : 'bg-transparent'
                  )}
                  role={item.unread ? 'status' : undefined}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        'min-w-0 truncate text-[0.8125rem]',
                        item.unread ? 'font-semibold text-foreground' : 'font-medium text-(--ui-text-secondary)'
                      )}
                    >
                      {item.job_name}
                    </span>
                    {item.running && (
                      <Badge size="xs" variant="warn">
                        {copy.running}
                      </Badge>
                    )}
                    <span className="ml-auto shrink-0 text-[0.6875rem] text-(--ui-text-tertiary) tabular-nums">
                      {relativeTime(item.delivered_at * 1000, now, locale)}
                    </span>
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-(--ui-text-secondary)">
                    <AgentMark
                      connectionId={item.connectionId}
                      fallback={
                        <ProfileGlyph
                          aria-hidden
                          color={resolveProfileColor(item.profile, colors)}
                          isDefault={item.profile === 'default'}
                          name={item.profile}
                        />
                      }
                      profile={item.profile}
                      size={16}
                    />
                    <span className="truncate">{ownerLabel(item.profile)}</span>
                  </span>
                  <span className="line-clamp-2 text-xs leading-relaxed text-(--ui-text-tertiary)">
                    {item.preview || copy.noPreview}
                  </span>
                </span>
              </RowButton>
            </li>
          ))}
        </ul>
      </div>
    )

  // Both shells share the filter; only the redesigned page uses the full header.
  if (portal) {
    return (
      <section {...props} aria-label={copy.title} className={cn('inbox-page', props.className)} data-page-surface="">
        <div className="inbox-stage page-stage">
          <PageHeader
            actions={controls}
            description={items.length === 0 ? undefined : copy.emptyDesc}
            title={copy.title}
          />
          <div className="inbox-body">{body}</div>
        </div>
      </section>
    )
  }

  return (
    <PageSearchShell
      {...props}
      searchHidden={items.length === 0}
      searchTrailingAction={controls}
      tabs={[{ id: 'all', label: copy.title, meta: loaded ? items.length : null }]}
      tabsAlign="start"
    >
      {body}
    </PageSearchShell>
  )
}
