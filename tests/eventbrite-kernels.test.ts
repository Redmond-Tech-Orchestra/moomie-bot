import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EVENTBRITE_CALCULATION_PY, eventbriteKernelPrelude } from '../src/features/eventbrite/python-kernels.js';

function findPython(): string | null {
  for (const cmd of [process.env.PYTHON, 'python3', 'python'].filter(Boolean) as string[]) {
    const probe = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim() === '3') return cmd;
  }
  return null;
}

const PYTHON = findPython();
const SNAPSHOT = '2026-06-25T09:18:00Z';
const NAME = "All the World's a Song: Orchestral Themes Inspired by Shakespeare";

type Json = Record<string, unknown>;

function attendee(id: string, classId: string, className: string, created: string, opts: Json = {}): Json {
  const price = (opts.price as string) ?? '0.00';
  const gross = (opts.gross as string) ?? price;
  const active = opts.active !== false;
  return {
    id,
    order_id: `o${id}`,
    ticket_class_id: classId,
    ticket_class_name: className,
    created,
    status: active ? 'Attending' : 'Not Attending',
    refunded: !active,
    cancelled: false,
    checked_in: opts.checkedIn === true,
    profile: { email: (opts.email as string) ?? `${id}@example.test` },
    costs: { base_price: { major_value: price }, gross: { major_value: gross } },
  };
}

function writeEvent(root: string, id: string, start: { utc: string; local: string }, end: string, classes: Json[], rows: Json[], seriesPageviews: number, trafficRetrieved: string, opts: { name?: string; seriesId?: string; frozen?: boolean; snapshot?: string } = {}): void {
  const dir = path.join(root, 'events', id);
  fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
  const write = (file: string, data: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
  const name = opts.name ?? NAME;
  const seriesId = opts.seriesId === undefined ? '900' : opts.seriesId;
  const snapshot = opts.snapshot ?? SNAPSHOT;
  write('_meta.json', { event_id: id, event_name: name, synced_at: snapshot, frozen: opts.frozen ?? false });
  write('event.json', {
    id,
    name: { text: name },
    ...(seriesId ? { series_id: seriesId, is_series: true } : {}),
    start: { ...start, timezone: 'America/Los_Angeles' },
    end: { utc: end },
  });
  write('ticket_classes.json', { pagination: {}, ticket_classes: classes });
  write('attendees.json', { retrieved_at: snapshot, items: rows });
  write('orders.json', { items: [] });
  write('reports/traffic_conversion.json', {
    retrieved_at: trafficRetrieved,
    event_id: id,
    series_id: seriesId,
    event_report: { report_event_id: id, totals: { traffic_pageviews: 5, attendee_quantity: rows.length, orders_sold: rows.length } },
    series_report: seriesId ? { report_event_id: seriesId, totals: { traffic_pageviews: seriesPageviews } } : {},
  });
}

// An ended single-date concert: 10 free tickets 30 days out, 10 more 10 days out (final 20).
// One buyer (t10) also holds a ticket to the July run.
function addPastConcert(root: string, registrationsPerDate = 10): void {
  const rows = [
    ...Array.from({ length: registrationsPerDate }, (_, i) => attendee(`p1${i}`, '71', 'General Admission (Free)', '2026-03-05T18:00:00Z', i === 0 ? { email: 't10@example.test' } : {})),
    ...Array.from({ length: registrationsPerDate }, (_, i) => attendee(`p2${i}`, '71', 'General Admission (Free)', '2026-03-25T18:00:00Z')),
  ];
  writeEvent(root, '700', { utc: '2026-04-04T23:00:00Z', local: '2026-04-04T16:00:00' }, '2026-04-05T01:00:00Z',
    [{ id: '71', name: 'General Admission (Free)', free: true, hidden: false, quantity_total: 500 }],
    rows, 0, '2026-04-06T00:00:00Z', { name: 'Spring Concert', seriesId: '', frozen: true, snapshot: '2026-04-06T00:00:00Z' });
}

// Mirrors the July 2026 run: same-named free Thursday and paid Saturday dates in one
// series, each carrying hidden zero-sale placeholder classes, snapshotted 3 weeks out.
function julySeriesFixture(thuSnapshot = SNAPSHOT): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-eventbrite-test-'));
  const thuRows = [
    ...Array.from({ length: 5 }, (_, i) => attendee(`t1${i}`, '11', 'General Admission (Free)', '2026-06-01T18:00:00Z')),
    ...Array.from({ length: 5 }, (_, i) => attendee(`t2${i}`, '11', 'General Admission (Free)', '2026-06-20T18:00:00Z')),
    ...Array.from({ length: 5 }, (_, i) => attendee(`t3${i}`, '11', 'General Admission (Free)', '2026-06-24T18:00:00Z')),
    attendee('t40', '11', 'General Admission (Free)', '2026-06-21T18:00:00Z', { active: false }),
  ];
  writeEvent(root, '901', { utc: '2026-07-17T02:00:00Z', local: '2026-07-16T19:00:00' }, '2026-07-17T04:00:00Z', [
    { id: '11', name: 'General Admission (Free)', free: true, hidden: false, quantity_total: 970 },
    { id: '12', name: 'Premium Admission (Paid)', free: false, hidden: true, quantity_total: 2, cost: { display: '$10.00' } },
  ], thuRows, 100, '2026-06-24T00:00:00Z', { snapshot: thuSnapshot });

  writeEvent(root, '902', { utc: '2026-07-18T23:00:00Z', local: '2026-07-18T16:00:00' }, '2026-07-19T01:00:00Z', [
    { id: '21', name: 'General Admission (Free)', free: true, hidden: true, quantity_total: 1 },
    { id: '22', name: 'Premium Admission (Paid)', free: false, hidden: false, quantity_total: 200, cost: { display: '$10.00' } },
    { id: '23', name: 'RTO Reserved', free: true, hidden: true, quantity_total: 150 },
  ], [
    attendee('s1', '22', 'Premium Admission (Paid)', '2026-06-10T18:00:00Z', { price: '10.00', gross: '12.51' }),
    attendee('s2', '22', 'Premium Admission (Paid)', '2026-06-22T18:00:00Z', { price: '10.00', gross: '12.51' }),
    attendee('s3', '22', 'Premium Admission (Paid)', '2026-06-22T18:00:00Z'),
    attendee('s4', '23', 'RTO Reserved', '2026-06-22T18:00:00Z'),
  ], 120, '2026-06-25T00:00:00Z');
  return root;
}

function runKernels(dataDir: string, body: string, now = SNAPSHOT, env?: Record<string, string>): Json {
  const script = `${eventbriteKernelPrelude()}\nimport json\nfrom eventbrite_kernels import *\n${body}`;
  const result = spawnSync(PYTHON!, ['-'], {
    cwd: dataDir,
    input: script,
    encoding: 'utf8',
    env: { ...process.env, EVENTBRITE_DATA_DIR: dataDir, EVENTBRITE_NOW: now, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Json;
}

test('sales card combines rolling counts and gross across dates without mixing projections', { skip: !PYTHON && 'python3 not available' }, (t) => {
  const root = julySeriesFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  addPastConcert(root, 250);
  const out = runKernels(root, `
import eventbrite_kernels as kernels
kernels._chart_daily_sales = lambda *args: None
ids = ["901", "902"]
card = sales_card(ids, "July series", False)
expected = sales_projection("901", default_comparables("901"))
final = sales_card(ids, "July series", True)
print(json.dumps({
    "card": card,
    "projections": [{k: entry[k] for k in ("event_ids", "bucket", "mid", "low", "high")}
                    for entry in expected["buckets"].values() if entry.get("mid") is not None],
    "final_projections": final["projections"],
}))`);
  assert.deepEqual(out.projections, [{ event_ids: ['901'], bucket: 'free', mid: 30, low: 30, high: 30 }]);
  assert.deepEqual(out.card, {
    last_day: 5, last_week: 13, prior_week: 8,
    gross: { '901': 0, '902': 25.02 },
    projections: out.projections, as_of: '2026-06-25T09:18:00+00:00',
  });
  assert.deepEqual(out.final_projections, []);
});

test('series_overview keeps same-named dates apart with local labels', { skip: !PYTHON && 'python3 not available' }, (t) => {
  const root = julySeriesFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = runKernels(root, 'print(json.dumps({"matches": events_matching("shakespeare"), "overview": series_overview("900")}, default=str))');

  const matches = out.matches as Json[];
  assert.deepEqual(matches.map((m) => m.label), ['Thu Jul 16 7:00pm', 'Sat Jul 18 4:00pm']);

  const overview = out.overview as Json;
  assert.equal(overview.shared_name, true);
  assert.equal(overview.parent_archived, false);
  assert.equal(overview.series_pageviews, 120, 'series page views come from the newest report, counted once');
  const [thu, sat] = overview.dates as Json[];
  assert.equal(thu.sells, 'free');
  assert.equal(thu.registered, 15);
  assert.equal(thu.not_attending, 1);
  assert.deepEqual(thu.ignored_placeholder_classes, ['Premium Admission (Paid)']);
  assert.equal(sat.sells, 'paid');
  assert.deepEqual(sat.ignored_placeholder_classes, ['General Admission (Free)']);

  const paid = (sat.buckets as Record<string, Json>).paid;
  assert.equal(paid.registrations, 3, 'a $0 comp on a paid class stays paid');
  assert.equal(paid.comps, 1);
  assert.equal(paid.face_value, 20);
  assert.equal(paid.gross, 25.02);
  assert.ok(Math.abs((paid.fees as number) - 5.02) < 1e-9);
});

test('registration_curve does not treat a live snapshot as final', { skip: !PYTHON && 'python3 not available' }, (t) => {
  const root = julySeriesFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = runKernels(root, 'print(json.dumps({"curve": registration_curve("901", "free"), "pace": registrations_by_period("901", days=7, periods=4)}, default=str))');

  const curve = out.curve as Record<string, Json>;
  assert.equal(curve.ended, false);
  assert.equal(curve.current, 15);
  assert.equal(curve.final, null);
  assert.deepEqual(curve.d28, { count: 5, pct_final: null });
  assert.deepEqual(curve.d21, { count: null, pct_final: null, future: true });
  assert.deepEqual(curve.d0, { count: null, pct_final: null, future: true });

  const pace = out.pace as Json[];
  assert.deepEqual(pace.map((p) => p.count), [5, 0, 0, 10]);
  assert.equal(pace[3].end_local, '2026-06-25T02:18-07:00');
});

test('sales_pace gives each date its own line, measured from that date, and compares at a point all dates reached', { skip: !PYTHON && 'python3 not available' }, (t) => {
  const root = julySeriesFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = runKernels(root, 'print(json.dumps(sales_pace(["shakespeare"], "all", days=30), default=str))');

  assert.equal(out.reference_tminus, 23.6, 'Saturday is 23.6 days out, so both dates have data at T-23.6');
  const [thu, sat] = out.concerts as Json[];
  assert.equal(thu.label, "All the World's a Song (Thu Jul 16)");
  assert.equal(sat.label, "All the World's a Song (Sat Jul 18)");
  assert.equal(thu.current, 15);
  assert.equal(sat.current, 4);
  assert.equal(thu.final, null);
  assert.equal(thu.at_reference, 10);
  assert.equal(sat.at_reference, 4);
  assert.deepEqual((thu.curve as Array<[number, number]>)[0], [30, 5]);
  assert.deepEqual((sat.curve as Array<[number, number]>)[0], [30, 1], "Saturday's T-30 is two days after Thursday's");
  assert.ok((thu.curve as Array<[number, number]>).every(([d]) => d >= 21.7), 'a live curve stops at the snapshot instead of flattening to day 0');
});

test('sales_projection projects each date separately and ignores placeholder capacity', { skip: !PYTHON && 'python3 not available' }, (t) => {
  const root = julySeriesFixture();
  addPastConcert(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = runKernels(root, 'print(json.dumps(sales_projection("901", comparables=["700"], buckets=("free",)), default=str))');

  const buckets = out.buckets as Record<string, Json>;
  assert.deepEqual(Object.keys(buckets), ['Thu Jul 16 free'], 'Saturday sells no free tickets, so it gets no free projection');
  const free = buckets['Thu Jul 16 free'];
  assert.equal(free.tminus, 21.7);
  assert.equal(free.current, 15);
  assert.equal(free.capacity, 970, "Saturday's hidden 0-sale free class is not real capacity");
  assert.deepEqual(free.by_comparable, [{ label: 'Spring Concert', pct_at_tminus: 50, projected_final: 30 }]);
  assert.equal(free.mid, 30);
  assert.equal(free.low, 30);
  assert.equal(free.high, 30);
});

test('repeat_customers counts a series once and matches people by email', { skip: !PYTHON && 'python3 not available' }, (t) => {
  const root = julySeriesFixture();
  addPastConcert(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = runKernels(root, 'print(json.dumps(repeat_customers(checked_in_only=False), default=str))');

  assert.equal(out.concerts, 2);
  assert.equal(out.people, 19 + 20 - 1);
  assert.equal(out.repeat_people, 1);
  assert.deepEqual(out.distribution, { 1: 37, 2: 1 });
});

test('a date whose snapshot stopped updating does not freeze the rest of the run', { skip: !PYTHON && 'python3 not available' }, (t) => {
  // Thursday was last synced Jun 20; Saturday is fresh on Jun 25.
  const root = julySeriesFixture('2026-06-20T00:00:00Z');
  addPastConcert(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = runKernels(root, 'print(json.dumps(sales_projection("901", comparables=["700"], buckets=("free", "paid")), default=str))');

  assert.equal(live.as_of, '2026-06-25T09:18:00+00:00', 'the run is as fresh as its newest snapshot');
  const buckets = live.buckets as Record<string, Json>;
  assert.equal(buckets['Sat Jul 18 paid'].current, 3, "Saturday's Jun 22 sales are not cut off at Thursday's snapshot");
  assert.equal(buckets['Thu Jul 16 free'].current, 5, 'Thursday still stops at its own snapshot');
  assert.equal(buckets['Thu Jul 16 free'].tminus, 27.1, 'Thursday is compared at its own snapshot lead time');

  const later = runKernels(root, 'print(json.dumps({"projection": sales_projection("901", comparables=["700"]), "overview": series_overview("901")}, default=str))', '2026-08-01T00:00:00Z');
  assert.equal((later.projection as Json).ended, true, 'the run ends by the clock even though no snapshot was taken after it');
  assert.deepEqual(((later.overview as Json).dates as Json[]).map((d) => d.ended), [true, true]);
});

function calculate(root: string, input: Json): Json {
  return runKernels(root, EVENTBRITE_CALCULATION_PY, SNAPSHOT, { EVENTBRITE_CALCULATION: JSON.stringify(input) });
}

test('attendance and oversell use pooled scans from settled dates and round up to a total ticket target', { skip: !PYTHON && 'python3 not available' }, (t) => {
  const root = julySeriesFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const classes = [
    { id: 'ga', name: 'GA', free: true },
    { id: 'premium', name: 'Premium', free: false },
    { id: 'ada', name: 'ADA Seating', free: true },
    { id: 'ada-paid', name: 'ADA Seating', free: false },
    { id: 'donation', name: 'Donation', donation: true },
    { id: 'reserved', name: 'Reserved', free: true },
  ];
  const early = '2026-03-05T18:00:00Z';
  const row = (id: string, ticket: string, opts?: Json) =>
    attendee(id, ticket, classes.find((c) => c.id === ticket)!.name, early, opts);
  const settled = [
    row('a', 'ga', { checkedIn: true }), row('b', 'ga'),
    row('c', 'ga', { active: false, checkedIn: true }),
    row('d', 'premium', { checkedIn: true }), // $0 comp stays in paid.
    row('e', 'ada', { checkedIn: true }), row('f', 'donation'), row('g', 'reserved'), row('j', 'ada-paid'),
  ];
  for (const [id, day, rows, frozen] of [
    ['701', '04', settled, true],
    ['702', '05', [row('h', 'ga')], true],
    ['703', '06', [row('i', 'ga', { checkedIn: true })], false],
  ] as const) {
    writeEvent(root, id, { utc: `2026-04-${day}T23:00:00Z`, local: `2026-04-${day}T16:00:00` },
      `2026-04-${day}T23:59:00Z`, classes, rows, 0, SNAPSHOT, { name: 'Past Concert', seriesId: '799', frozen });
  }
  const rates = calculate(root, { calculation: 'attendance_rates', concerts: ['701', '702'] });
  const tiers = rates.tiers as Record<string, Json>;
  assert.deepEqual(tiers.ga, { checked_in: 1, registered: 3, no_shows: 2, checkin_pct: 33.33, no_show_pct: 66.67 });
  assert.equal(tiers.free.registered, 4, 'free rate includes ADA; GA rate does not');
  assert.equal(tiers.premium.checkin_pct, 100, 'paid comp is counted with its paid tier');
  assert.deepEqual((rates.excluded_unsettled_or_cancelled as Json[]).map((d) => d.event_id), ['703']);

  const target = calculate(root, { calculation: 'oversell', seat_capacity: 482, target_fill_pct: 85, tier: 'ga' });
  assert.equal(target.target_seats, 410);
  assert.equal(target.tickets_to_sell, 1230, 'use the unrounded 1/3 rate, not the displayed 33.33%');
  assert.equal(target.expected_checkins, 410);
  assert.deepEqual((target.dates as Json[]).map((d) => d.event_id), ['701', '702']);
  const noHistory = calculate(root, { calculation: 'oversell', seat_capacity: 482, target_fill_pct: 85, tier: 'ga', concerts: ['901'] });
  assert.equal(noHistory.tickets_to_sell, null);
  assert.match(String(noHistory.unavailable), /No historical registrations/);
  const noScans = calculate(root, { calculation: 'oversell', seat_capacity: 482, target_fill_pct: 85, tier: 'ada_paid' });
  assert.equal(noScans.tickets_to_sell, null);
  assert.match(String(noScans.unavailable), /0%; no finite ticket target/);
});

test('ticket-class projections use matching historical tiers without pooling paid classes', { skip: !PYTHON && 'python3 not available' }, async (t) => {
  const root = julySeriesFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tc = (id: string, name: string, price: string, cap: number, hidden = false) => ({
    id, name, free: false, cost: { major_value: price, currency: 'USD' }, quantity_total: cap, hidden,
  });
  const sale = (id: string, ticket: Json, date: string) =>
    attendee(id, String(ticket.id), String(ticket.name), `${date}T18:00:00Z`);
  const premium = tc('8', 'Premium', '25.00', 3);
  const lite = tc('9', 'Premium Lite', '15.00', 20);
  const noMatch = tc('10', 'Premium', '30.00', 20);
  writeEvent(root, '902', { utc: '2026-07-18T23:00:00Z', local: '2026-07-18T16:00:00' }, '2026-07-19T01:00:00Z', [
    premium, lite, noMatch, tc('11', 'Hidden Premium', '25.00', 1, true),
  ], [
    sale('a', premium, '2026-06-10'), sale('b', premium, '2026-06-10'),
    sale('c', lite, '2026-06-10'), sale('d', noMatch, '2026-06-10'),
  ], 0, SNAPSHOT);
  const prevPremium = tc('800', 'Premium', '25.00', 20);
  const prevLite = tc('801', 'Premium Lite', '15.00', 20);
  writeEvent(root, '800', { utc: '2026-04-04T23:00:00Z', local: '2026-04-04T16:00:00' }, '2026-04-05T01:00:00Z', [
    prevPremium, prevLite,
  ], [
    sale('a', prevPremium, '2026-03-01'), sale('b', prevPremium, '2026-04-01'),
    sale('c', prevLite, '2026-03-01'), sale('d', prevLite, '2026-03-01'),
  ], 0, SNAPSHOT, { name: 'Comparable', seriesId: '', frozen: true });

  const projection = calculate(root, { calculation: 'projection', concert: '902', comparables: ['800'], by_ticket_class: true });
  const buckets = projection.buckets as Record<string, Json>;
  assert.deepEqual(Object.keys(buckets), ['Thu Jul 16 11', 'Sat Jul 18 8', 'Sat Jul 18 9', 'Sat Jul 18 10']);
  assert.deepEqual([buckets['Sat Jul 18 8'].current, buckets['Sat Jul 18 8'].mid, buckets['Sat Jul 18 8'].uncapped_mid], [2, 3, 4]);
  assert.deepEqual([buckets['Sat Jul 18 9'].current, buckets['Sat Jul 18 9'].mid], [1, 1]);
  assert.equal(buckets['Sat Jul 18 10'].price, 30);
  assert.equal(buckets['Sat Jul 18 10'].mid, undefined, 'same name at another price is not a comparable');
  const pace = calculate(root, { calculation: 'sales_pace', concerts: ['902'], bucket: 'paid', days: 30 });
  assert.deepEqual((pace.concerts as Json[]).map((date) => date.current), [0, 4]);

  const matplotlib = spawnSync(PYTHON!, ['-c', 'import matplotlib']).status === 0;
  await t.test('renders those same projections as a PNG', { skip: !matplotlib && 'matplotlib not available' }, () => {
    const graph = calculate(root, { calculation: 'projection', concert: '902', comparables: ['800'], by_ticket_class: true, chart: true });
    const chart = fs.readFileSync(path.join(root, String(graph.file)));
    assert.equal(chart.subarray(1, 4).toString('ascii'), 'PNG');
    assert.deepEqual(graph.projection, projection);
  });
});