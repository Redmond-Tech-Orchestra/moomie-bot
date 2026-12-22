import assert from 'node:assert/strict';
import test from 'node:test';
import {
  diffConcerts,
  matchRoadmapIssue,
  matchTrackerEvent,
  parseShows,
  renderPinnedSummary,
  renderRoadmapSection,
  syncProjection,
  upsertManagedSection,
  type Concert,
} from '../src/features/org-knowledge/concerts.js';

const venues = {
  rhs: { name: 'Redmond High School', streetAddress: '17272 NE 104th St', addressLocality: 'Redmond', addressRegion: 'WA', postalCode: '98052' },
  kpc: { name: 'Kirkland Performance Center', addressLocality: 'Kirkland', addressRegion: 'WA' },
};

const pathetique: Concert = {
  id: 'pathetique-2027',
  title: 'Tchaikovsky Pathétique Symphony',
  date: '2027-04-01T19:00:00-07:00',
  dateDisplay: ['April 1, 2027 · 7:00 PM', 'April 3, 2027 · 4:00 PM'],
  venueId: 'rhs',
  status: 'upcoming',
  description: 'Sixth Symphony',
};

test('parseShows reads every show from dateDisplay with DST-correct Pacific times', () => {
  const shows = parseShows(pathetique);
  assert.deepEqual(shows.map((s) => s.date), ['2027-04-01', '2027-04-03']);
  assert.equal(shows[0].start?.toISOString(), '2027-04-02T02:00:00.000Z');
  assert.equal(shows[1].start?.toISOString(), '2027-04-03T23:00:00.000Z');
  // November is PST (UTC-8) even though the website writes -07:00 offsets.
  const nov = parseShows({ ...pathetique, dateDisplay: 'November 13, 2026 · 6:30 PM' });
  assert.equal(nov[0].start?.toISOString(), '2026-11-14T02:30:00.000Z');
  // Falls back to `date` when there is no display string.
  assert.deepEqual(parseShows({ ...pathetique, dateDisplay: undefined, performances: [] }), [{
    date: '2027-04-01',
    start: new Date('2027-04-02T02:00:00.000Z'),
    label: '2027-04-01T19:00:00-07:00',
  }]);
});

test('parseShows prefers performances and labels date-only and timed shows in Pacific time', () => {
  const shows = parseShows({
    ...pathetique,
    performances: ['2027-04-03T16:00:00-07:00', '2027-04-01T19:00:00-07:00', '2025-01-25', '2026-11-13T18:30:00-08:00'],
  });
  assert.deepEqual(shows, [
    { date: '2025-01-25', start: undefined, label: 'January 25, 2025' },
    { date: '2026-11-13', start: new Date('2026-11-14T02:30:00Z'), label: 'November 13, 2026 · 6:30 PM' },
    { date: '2027-04-01', start: new Date('2027-04-02T02:00:00Z'), label: 'April 1, 2027 · 7:00 PM' },
    { date: '2027-04-03', start: new Date('2027-04-03T23:00:00Z'), label: 'April 3, 2027 · 4:00 PM' },
  ]);
});

test('equivalent legacy and performances concerts have identical sync output', () => {
  const { date: _date, dateDisplay: _dateDisplay, ...details } = pathetique;
  const migrated = { ...details, performances: ['2027-04-01T19:00:00-07:00', '2027-04-03T16:00:00-07:00'] };
  assert.deepEqual(syncProjection(migrated, venues), syncProjection(pathetique, venues));
  assert.equal(renderRoadmapSection(migrated, venues, 'https://site', 'https://src'),
    renderRoadmapSection(pathetique, venues, 'https://site', 'https://src'));
  assert.equal(renderPinnedSummary(migrated, venues, 'https://site'), renderPinnedSummary(pathetique, venues, 'https://site'));
});

test('diffConcerts reports only concerts whose synced details changed', () => {
  const other: Concert = { ...pathetique, id: 'other', title: 'Other' };
  const before = [pathetique, other];
  assert.equal(diffConcerts(before, venues, [{ ...pathetique, description: 'New blurb' }, other], venues).length, 0);

  const moved = { ...pathetique, venueId: 'kpc' };
  const changes = diffConcerts(before, venues, [moved, other], venues);
  assert.deepEqual(changes.map((c) => c.concert.id), ['pathetique-2027']);
  assert.equal(changes[0].before?.venueId, 'rhs');

  // A venues.json edit alone propagates to concerts using that venue.
  const renamed = { ...venues, rhs: { ...venues.rhs, name: 'RHS Theater' } };
  assert.equal(diffConcerts(before, venues, before, renamed).length, 2);
  // New concerts count as changes with no `before`.
  const added = diffConcerts([], venues, [pathetique], venues);
  assert.equal(added.length, 1);
  assert.equal(added[0].before, undefined);
});

test('managed Roadmap section is appended once and replaced in place', () => {
  const section = renderRoadmapSection(pathetique, venues, 'https://site', 'https://src');
  assert.match(section, /Redmond High School, 17272 NE 104th St, Redmond, WA 98052/);
  const body = 'Concert at RHS\nThursday 4/1 and Saturday 4/3';
  const once = upsertManagedSection(body, pathetique.id, section);
  assert.ok(once.startsWith(body));
  const updated = renderRoadmapSection({ ...pathetique, venueId: 'kpc' }, venues, 'https://site', 'https://src');
  const twice = upsertManagedSection(once, pathetique.id, updated);
  assert.ok(twice.startsWith(body));
  assert.equal(twice.split('<!-- /moomie:concert-sync -->').length, 2);
  assert.match(twice, /Kirkland Performance Center/);
  assert.doesNotMatch(twice, /Redmond High School/);
});

test('matchRoadmapIssue prefers the managed marker, then a unique M/D mention', () => {
  const issues = [
    { number: 9, title: 'Spring 2027 Concert', body: 'Concert at RHS\nThursday 4/1 and Saturday 4/3' },
    { number: 10, title: 'Summer 2027 Concert', body: 'Concert at Benaroya Hall 7/25' },
    { number: 11, title: 'Rehearsal', body: 'starts 4/10' },
  ];
  assert.equal(matchRoadmapIssue(issues, 'pathetique-2027', ['2027-04-01'])?.number, 9);
  assert.equal(matchRoadmapIssue(issues, 'x', ['2027-04-01', '2027-07-25']), undefined, 'ambiguous');
  assert.equal(matchRoadmapIssue(issues, 'x', ['2027-04-03'])?.number, 9);
  assert.equal(matchRoadmapIssue(issues, 'x', ['2027-04-11']), undefined, '4/1 must not match 4/10 or 4/11');
  assert.equal(matchRoadmapIssue(issues, 'rach-fest', ['2025-04-03']), undefined, 'year in the title must match');
  const marked = [...issues, { number: 12, title: 'Renamed', body: `<!-- moomie:concert-sync id=summer -->` }];
  assert.equal(matchRoadmapIssue(marked, 'summer', ['2027-04-01'])?.number, 12);
});

test('matchTrackerEvent picks the tightest live channel covering a show date', () => {
  const events = [
    { id: 1, date: '2027-01-07', end_date: '2027-04-03', channel_id: 'season', archived: 0 },
    { id: 2, date: '2027-04-01', end_date: '2027-04-03', channel_id: 'spring', archived: 0 },
    { id: 3, date: '2027-04-01', end_date: null, channel_id: 'old', archived: 1 },
    { id: 4, date: '2027-04-01', end_date: null, channel_id: null, archived: 0 },
  ];
  assert.equal(matchTrackerEvent(events, ['2027-04-03'])?.id, 2);
  assert.equal(matchTrackerEvent(events, ['2027-05-01']), undefined);
});
