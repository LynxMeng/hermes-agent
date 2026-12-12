export interface RosterProfileMetadata {
  display_name?: string
  description?: string
  title?: string
  ui_meta?: Record<string, unknown>
  has_avatar?: boolean
}

/** Preserve the order and unique names of one gateway's `/api/profiles` inventory.
 * Only these presentation fields travel with the roster, never the raw profile
 * (which also contains the path, model, provider, etc.). Shared by the Webapp and Electron. */
export function rosterProfilesFromApi(profiles: unknown[]): Map<string, RosterProfileMetadata> {
  const rows = new Map<string, RosterProfileMetadata>()

  for (const profile of profiles) {
    const record = profile && typeof profile === 'object' ? (profile as Record<string, unknown>) : {}
    const name = String(record.name || '').trim()

    if (!name) {
      continue
    }

    const metadata: RosterProfileMetadata = {}

    if (typeof record.display_name === 'string' && record.display_name.trim()) {
      metadata.display_name = record.display_name.trim()
    }

    // `/api/profiles` names the Bot Mode title `bot_title`. Carry it even
    // when empty so a refreshed remote row can clear stale renderer state.
    if (typeof record.bot_title === 'string') {
      metadata.title = record.bot_title.trim()
    }

    if (typeof record.description === 'string') {
      metadata.description = record.description.trim()
    }

    if (record.ui_meta && typeof record.ui_meta === 'object') {
      metadata.ui_meta = record.ui_meta as Record<string, unknown>
    }

    if (typeof record.has_avatar === 'boolean') {
      metadata.has_avatar = record.has_avatar
    }

    rows.set(name, metadata)
  }

  return rows
}
