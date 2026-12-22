import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSalesCard, isFinalSalesCard, salesCardDateIds, salesCardEventId, salesCardRunDay } from '../src/features/eventbrite/sales-card.js';

test('daily sales cards catch up on startup and run at 8 Pacific across DST', () => {
  const before = new Date('2027-04-03T14:59:00Z');
  assert.equal(salesCardRunDay(before, false, '2027-04-02'), undefined);
  assert.equal(salesCardRunDay(before, true, '2027-04-02'), '2027-04-03');
  assert.equal(salesCardRunDay(before, true, '2027-04-03'), undefined);
  assert.equal(salesCardRunDay(new Date('2027-04-03T15:00:00Z'), false), '2027-04-03');
  assert.equal(salesCardRunDay(new Date('2027-01-03T16:00:00Z'), false), '2027-01-03');
});

test('extract a numeric ID from explicit Eventbrite links only', () => {
  assert.equal(salesCardEventId(' 110 '), '110');
  assert.equal(salesCardEventId('https://www.eventbrite.com/e/spring-2027-tickets-110?aff=website'), '110');
  assert.equal(salesCardEventId('https://eventbrite.com/e/110/'), '110');
  assert.equal(salesCardEventId('https://www.eventbrite.com/myevent?eid=110'), '110');
  assert.equal(salesCardEventId('https://eventbrite.com.example.org/e/spring-tickets-110'), undefined);
  assert.equal(salesCardEventId('spring concert'), undefined);
});

test('an explicit child links just that date; a series links its eligible dates', () => {
  const events = [
    { id: '98', series_id: '99', status: 'completed' },
    { id: '111', series_id: '110', status: 'live' },
    { id: '112', series_id: '110', status: 'draft' },
    { id: '113', series_id: '110', status: 'started' },
    { id: '114', series_id: '110', status: 'completed' },
    { id: '115', series_id: '110', status: 'canceled' },
    { id: '120', series_id: null, status: 'draft' },
  ];
  assert.deepEqual(salesCardDateIds('112', events), ['112']);
  assert.deepEqual(salesCardDateIds('110', events), ['111', '112', '113', '114']);
  assert.deepEqual(salesCardDateIds('120', events), ['120']);
  assert.deepEqual(salesCardDateIds('99', events), []);
  assert.deepEqual(salesCardDateIds('121', events), []);
});

test('finalization waits for the last local show date and Eventbrite end', () => {
  const now = new Date('2027-04-04T15:00:00Z');
  assert.equal(isFinalSalesCard('2027-04-04', ['2027-04-04T01:00:00Z'], now), false);
  assert.equal(isFinalSalesCard('2027-04-03', ['2027-04-04T16:00:00Z'], now), false);
  assert.equal(isFinalSalesCard('2027-04-03', ['2027-04-02T04:00:00Z', '2027-04-04T01:00:00Z'], now), true);
});

test('a draft without scheduled dates shows availability instead of zero sales', () => {
  const { description } = formatSalesCard({
    title: 'Draft Concert', final: false, asOf: '2027-04-03T15:00:00Z', lastDay: 0, lastWeek: 0, priorWeek: 0,
    dates: [], unavailableDates: [{ start: '', status: 'draft' }],
  });
  assert.match(description, /^Not on sale yet\./);
  assert.doesNotMatch(description, /registrations|Projected final/);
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
