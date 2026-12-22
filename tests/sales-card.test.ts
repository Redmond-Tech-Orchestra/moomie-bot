import assert from 'node:assert/strict';
import test from 'node:test';
import {
  eventbriteTicketId, formatSalesCard, isFinalSalesCard, liveSalesByConcert, matchSalesConcert, resolveSalesCard, salesCardRunDay,
} from '../src/features/eventbrite/sales-card.js';

test('daily sales cards catch up on startup and run at 8 Pacific across DST', () => {
  const before = new Date('2027-04-03T14:59:00Z');
  assert.equal(salesCardRunDay(before, false, '2027-04-02'), undefined);
  assert.equal(salesCardRunDay(before, true, '2027-04-02'), '2027-04-03');
  assert.equal(salesCardRunDay(before, true, '2027-04-03'), undefined);
  assert.equal(salesCardRunDay(new Date('2027-04-03T15:00:00Z'), false), '2027-04-03');
  assert.equal(salesCardRunDay(new Date('2027-01-03T16:00:00Z'), false), '2027-01-03');
});

test('match dates in Pacific time and reject ambiguous show times', () => {
  const concert = { id: 'spring', title: 'Spring Concert', date: '2027-04-01', dateDisplay: ['April 1, 2027 7:00 PM', 'April 3, 2027 4:00 PM'] };
  const event = { id: '111', series_id: '110', name: 'Spring concert tickets', start_utc: '2027-04-02T02:00:00Z' };
  assert.equal(matchSalesConcert(event, [concert]), concert);
  const other = { ...concert, id: 'other', title: 'Another Concert' };
  assert.equal(matchSalesConcert(event, [concert, other]), undefined);
  const linked = { ...concert, ticketsUrl: 'https://www.eventbrite.com/e/spring-tickets-110' };
  assert.equal(matchSalesConcert(event, [other, linked]), linked);
  assert.equal(matchSalesConcert({ ...event, start_utc: '2027-04-02T03:00:00Z' }, [concert]), undefined);
});

test('ticket links identify Eventbrite events in common URL shapes', () => {
  assert.equal(eventbriteTicketId('https://www.eventbrite.com/e/spring-tickets-110?aff=site'), '110');
  assert.equal(eventbriteTicketId('https://www.eventbrite.com/e/110'), '110');
  assert.equal(eventbriteTicketId('https://www.eventbrite.com/checkout?eid=110'), '110');
  assert.equal(eventbriteTicketId('https://example.com/tickets'), undefined);
  assert.equal(eventbriteTicketId(''), undefined);
});

test('the command explains why a channel has no sales card match', () => {
  const pathetique = {
    id: 'pathetique-2027', title: 'Tchaikovsky Pathétique Symphony', date: '2027-04-01T19:00:00-07:00',
    dateDisplay: ['April 1, 2027 · 7:00 PM', 'April 3, 2027 · 4:00 PM'],
  };
  const tracker = { id: 12, date: '2027-04-01', end_date: null, channel_id: 'pathetique', archived: 0 };
  const now = new Date('2026-12-22T10:00:00Z');
  // Production on 2026-12-22: the organization had no live events, only a draft test.
  const draft = { id: '1999144576243', series_id: null, name: 'Reserved Seating, Test',
    start_utc: '2026-11-02T00:00:00Z', end_utc: '2026-11-02T02:00:00Z', status: 'draft' };
  assert.deepEqual(resolveSalesCard([], [pathetique], [draft], now), { reason: 'no-tracker', candidates: [] });
  assert.deepEqual(resolveSalesCard([{ ...tracker, date: '2027-05-01' }], [pathetique], [], now),
    { reason: 'no-concert', candidates: [] });
  assert.deepEqual(resolveSalesCard([tracker], [pathetique], [draft], now),
    { reason: 'no-live-event', candidates: [pathetique] });

  const live = { id: '201', series_id: '200', name: 'Pathetique', start_utc: '2027-04-02T02:00:00Z',
    end_utc: '2027-04-02T04:00:00Z', status: 'live' };
  const matinee = { ...live, id: '202', start_utc: '2027-04-03T23:00:00Z', end_utc: '2027-04-04T01:00:00Z' };
  assert.deepEqual(resolveSalesCard([tracker], [pathetique], [draft, live, matinee], now),
    { concert: pathetique, lastShow: '2027-04-03', eventIds: ['201', '202'] });
});

test('finalization waits for the last local show date and Eventbrite end', () => {
  const now = new Date('2027-04-04T15:00:00Z');
  assert.equal(isFinalSalesCard('2027-04-04', ['2027-04-04T01:00:00Z'], now), false);
  assert.equal(isFinalSalesCard('2027-04-03', ['2027-04-04T16:00:00Z'], now), false);
  assert.equal(isFinalSalesCard('2027-04-03', ['2027-04-02T04:00:00Z', '2027-04-04T01:00:00Z'], now), true);
});

test('live sales matching groups both website show dates and excludes unavailable events', () => {
  const concert = {
    id: 'spring', title: 'Spring Concert', date: '2027-04-01T19:00:00-07:00',
    dateDisplay: ['April 1, 2027 · 7:00 PM', 'April 3, 2027 · 4:00 PM'],
  };
  const first = { id: '111', series_id: '110', name: 'Spring concert tickets', start_utc: '2027-04-02T02:00:00Z',
    end_utc: '2027-04-02T04:00:00Z', status: 'live' };
  const second = { ...first, id: '112', start_utc: '2027-04-03T23:00:00Z', end_utc: '2027-04-04T01:00:00Z' };
  const expired = { ...first, id: '113', end_utc: '2027-04-02T03:00:00Z' };
  const now = new Date('2027-04-02T03:30:00Z');
  assert.deepEqual([...liveSalesByConcert([
    first, second, expired, { ...second, id: '114', status: 'draft' }, { ...second, id: '115', end_utc: '' },
  ], [concert], now)], [['spring', ['111', '112']]]);
  assert.equal(liveSalesByConcert([], [concert], now).size, 0);
});

test('format a sales card with real tiers, projections, and a quiet pace note', () => {
  const input = {
    title: 'Spring Concert', final: false, asOf: '2027-04-03T15:00:00Z',
    lastDay: 1, lastWeek: 24, priorWeek: 28,
    dates: [{
      start: '2027-04-03T23:00:00Z', gross: '$240.00',
      tiers: [
        { name: 'Premium *reserved*', sold: 25, capacity: 100, hidden: false },
        { name: 'Placeholder', sold: 0, capacity: 1, hidden: true },
        { name: 'Hidden with sales', sold: 2, capacity: null, hidden: true },
      ],
      projections: [{ bucket: 'paid', mid: 60, low: 50, high: 70 }],
    }],
  };
  const { title, description } = formatSalesCard(input);
  assert.equal(title, 'Ticket sales: Spring Concert');
  assert.match(description, /Last 1 day:\*\* 1 \| \*\*Last 7 days:\*\* 24/);
  assert.match(description, /Gross: \$240\.00/);
  assert.match(description, /Premium \\\*reserved\\\*: 25 \/ 100/);
  assert.match(description, /Hidden with sales: 2 \/ unknown/);
  assert.doesNotMatch(description, /Placeholder/);
  assert.match(description, /Projected final: paid 60 \(50 to 70\)/);
  assert.match(description, /below half the prior 7-day average \(4\.0\/day\)/);
  assert.ok(description.endsWith(`Updated <t:${Date.parse(input.asOf) / 1000}:f>`));
  assert.doesNotMatch(formatSalesCard({ ...input, lastDay: 2 }).description, /below half/);
  const final = formatSalesCard({ ...input, final: true });
  assert.match(final.title, /Ticket sales \(final\)/);
  assert.doesNotMatch(final.description, /Projected final|below half/);
});
