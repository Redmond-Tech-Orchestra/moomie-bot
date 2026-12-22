/**
 * Live ticket-sales tool for current (non-ended) Eventbrite events.
 *
 * Uses the cheap /reports/* endpoints for aggregate numbers + /ticket_classes/
 * for per-tier capacity remaining. Results are cached in-process for LIVE_TTL_MS
 * to keep latency low when the LLM hits this tool multiple times per conversation.
 *
 * This module deliberately stays shallow — no per-attendee data is fetched here.
 * If the LLM needs that (analytics over past events), it goes through the archive.
 */

import { EVENTBRITE_ORG_ID } from '../../config.js';
import { createLogger } from '../../logger.js';
import { getClient } from './client.js';

const log = createLogger('Eventbrite.live');

const LIVE_TTL_MS = 60 * 1000;

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry<unknown>>();

async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.data as T;
  }
  const data = await fn();
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
  return data;
}

export interface TicketClass {
  id: string;
  name: string;
  cost?: { display: string; major_value: string };
  quantity_total?: number;
  quantity_sold?: number;
  on_sale_status?: string;
  hidden?: boolean;
}

export interface ActiveEvent {
  id: string;
  name: string;
  /** Local start (event timezone). Several dates of one run can share a name; this tells them apart. */
  start_local: string | null;
  timezone: string | null;
  series_id: string | null;
  start_utc: string;
  end_utc: string;
  status: string;
  url: string;
}

interface LiveEventSales {
  event: ActiveEvent;
  sales: {
    gross: string | null;
    net: string | null;
    total_attendees: number | null;
    by_ticket: Array<{
      ticket_class_id: string;
      name: string;
      sold: number;
      capacity: number | null;
      remaining: number | null;
      price: string | null;
      /** Hidden classes with 0 sold are placeholders for tiers this date doesn't sell. */
      hidden: boolean;
    }>;
  };
  retrieved_at: string;
  cache_ttl_seconds: number;
}

export interface OrgEventRaw {
  id: string;
  name?: { text?: string } | null;
  start?: { utc?: string; local?: string; timezone?: string } | null;
  series_id?: string;
  end?: { utc?: string } | null;
  status?: string;
  url?: string;
}

interface ReportsAttendeesResponse {
  attendees?: { num_attendees?: number };
  data?: Array<Record<string, unknown>>;
  // Other fields exist but we don't use them.
}

interface ReportsSalesResponse {
  // Eventbrite's sales report is a multi-section blob. We pluck the
  // top-level summary fields if present and otherwise fall back to null.
  gross?: { display?: string };
  net?: { display?: string };
  costs?: Record<string, { display?: string }>;
}

export function eventMetadata(event: OrgEventRaw): ActiveEvent {
  return {
    id: event.id,
    name: event.name?.text || `Eventbrite event ${event.id}`,
    start_local: event.start?.local ?? null,
    timezone: event.start?.timezone ?? null,
    series_id: event.series_id ?? null,
    start_utc: event.start?.utc ?? '',
    end_utc: event.end?.utc ?? '',
    status: event.status ?? 'unknown',
    url: event.url ?? '',
  };
}

export function toSalesTiers(ticketClasses: TicketClass[]): LiveEventSales['sales']['by_ticket'] {
  return ticketClasses.map((tc) => ({
    ticket_class_id: tc.id,
    name: tc.name,
    sold: tc.quantity_sold ?? 0,
    capacity: tc.quantity_total ?? null,
    remaining: tc.quantity_total != null ? Math.max(0, tc.quantity_total - (tc.quantity_sold ?? 0)) : null,
    price: tc.cost?.display ?? null,
    hidden: tc.hidden ?? false,
  }));
}

export function getEventMetadata(eventId: string): Promise<ActiveEvent> {
  return cached(`event:${eventId}`, LIVE_TTL_MS, async () => (
    eventMetadata(await getClient().get<OrgEventRaw>(`/events/${eventId}/`))
  ));
}

export function listOrganizationEvents(): Promise<ActiveEvent[]> {
  return cached('org-events', LIVE_TTL_MS, async () => {
    const { items } = await getClient().getPaginated<OrgEventRaw>(
      `/organizations/${EVENTBRITE_ORG_ID}/events/?order_by=start_asc`, 'events',
    );
    return items.map(eventMetadata);
  });
}

/** List all active (non-ended, non-canceled, non-draft) events in the org. */
export async function listActiveEvents(): Promise<ActiveEvent[]> {
  return cached('active-events', LIVE_TTL_MS, async () => {
    const client = getClient();
    const { items } = await client.getPaginated<OrgEventRaw>(
      `/organizations/${EVENTBRITE_ORG_ID}/events/?status=live&order_by=start_asc`,
      'events',
    );
    return items.map(eventMetadata);
  });
}

/** Live sales for a single event. */
export async function getLiveSalesForEvent(eventId: string): Promise<LiveEventSales> {
  return cached(`live-sales:${eventId}`, LIVE_TTL_MS, async () => {
    const client = getClient();
    const [event, ticketClassesBlob, salesReport, attendeesReport] = await Promise.all([
      getEventMetadata(eventId),
      client.get<{ ticket_classes: TicketClass[] }>(`/events/${eventId}/ticket_classes/`),
      client.get<ReportsSalesResponse>(
        `/organizations/${EVENTBRITE_ORG_ID}/reports/sales/?event_ids=${eventId}`,
      ).catch((err) => {
        log.warn(`reports/sales failed for ${eventId}:`, err);
        return {} as ReportsSalesResponse;
      }),
      client.get<ReportsAttendeesResponse>(
        `/organizations/${EVENTBRITE_ORG_ID}/reports/attendees/?event_ids=${eventId}`,
      ).catch((err) => {
        log.warn(`reports/attendees failed for ${eventId}:`, err);
        return {} as ReportsAttendeesResponse;
      }),
    ]);

    return {
      event,
      sales: {
        gross: salesReport.gross?.display ?? null,
        net: salesReport.net?.display ?? null,
        total_attendees: attendeesReport.attendees?.num_attendees ?? null,
        by_ticket: toSalesTiers(ticketClassesBlob.ticket_classes ?? []),
      },
      retrieved_at: new Date().toISOString(),
      cache_ttl_seconds: LIVE_TTL_MS / 1000,
    };
  });
}

/** If no eventId is given, returns live sales for all active events. */
export async function getLiveSales(eventId?: string): Promise<LiveEventSales[]> {
  if (eventId) {
    return [await getLiveSalesForEvent(eventId)];
  }
  const events = await listActiveEvents();
  return Promise.all(events.map((e) => getLiveSalesForEvent(e.id)));
}
