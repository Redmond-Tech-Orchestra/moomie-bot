import assert from 'node:assert/strict';
import test from 'node:test';
import { readPlanningIssueFields } from '../src/features/planning/board.js';
import {
  formatPlanningCard,
  matchConcert,
  planningConcerts,
  summarizePlanning,
  type PlanningItem,
} from '../src/features/planning/summary.js';

let next = 1;
function item(overrides: Partial<PlanningItem> = {}): PlanningItem {
  const number = next++;
  return {
    number,
    title: `Deliverable ${number}`,
    url: `https://github.com/Redmond-Tech-Orchestra/planning/issues/${number}`,
    repo: 'planning',
    open: true,
    status: 'Todo',
    team: 'Logistics',
    start: null,
    due: null,
    milestone: '2027-04 Pathétique',
    milestoneDue: '2027-04-03',
    assignees: [],
    ...overrides,
  };
}

const today = '2027-03-01';

test('org issue dates drive grouping and the Team option appears in the card', () => {
  function deliverable(start: string, target: string): PlanningItem {
    return item(readPlanningIssueFields([
      null,
      { __typename: 'IssueFieldSingleSelectValue', field: { name: 'Team' }, name: 'Marketing' },
      { __typename: 'IssueFieldDateValue', field: { name: 'Target date' }, value: target },
      { __typename: 'IssueFieldDateValue', field: { name: 'Start date' }, value: start },
      { __typename: 'IssueFieldDateValue', field: { name: 'Due' }, value: '2027-01-01' },
    ]));
  }

  const overdue = deliverable('2027-02-20', '2027-02-27');
  const active = deliverable('2027-03-01', '2027-03-08');
  const upcoming = deliverable('2027-03-12', '2027-03-26');
  const summary = summarizePlanning([overdue, active, upcoming], today);
  assert.deepEqual(summary.overdue, [overdue]);
  assert.deepEqual(summary.active, [active]);
  assert.deepEqual(summary.upcoming, [upcoming]);
  const card = formatPlanningCard(summary, {
    today, boardUrl: 'https://example.test', boardTitle: 'Concert Planning',
  });
  assert.match(card.description, /Marketing/);
});

test('missing org issue fields stay unset', () => {
  assert.deepEqual(readPlanningIssueFields(), { team: null, start: null, due: null });
  assert.deepEqual(readPlanningIssueFields([
    { __typename: 'IssueFieldTextValue' },
    { __typename: 'IssueFieldSingleSelectValue', field: null, name: 'Marketing' },
    { __typename: 'IssueFieldDateValue', field: { name: 'Start date' }, value: '2027-03-01' },
  ]), { team: null, start: '2027-03-01', due: null });
});

test('summarizePlanning groups open deliverables by due date, start date and status', () => {
  const overdue = item({ start: '2027-02-20', due: '2027-02-27' });
  const started = item({ start: '2027-03-01', due: '2027-03-08' });
  const inProgress = item({ status: 'In progress', start: '2027-03-20', due: '2027-03-27' });
  const dueSoon = item({ start: '2027-03-08', due: '2027-03-15' });
  const startsSoon = item({ start: '2027-03-15', due: '2027-04-01' });
  const later = item({ start: '2027-03-25', due: '2027-04-01' });
  const undated = item();
  const closed = item({ open: false, due: '2027-02-01' });
  const done = item({ status: 'Done', due: '2027-02-01' });
  const otherConcert = item({ milestone: '2027-07 Friends and Family', due: '2027-02-01' });

  const all = summarizePlanning([later, dueSoon, overdue, started, inProgress, startsSoon, undated, closed, done, otherConcert], today);
  assert.deepEqual(all.overdue.map((i) => i.number), [otherConcert.number, overdue.number]);
  assert.deepEqual(all.active.map((i) => i.number), [started.number, inProgress.number]);
  assert.deepEqual(all.upcoming.map((i) => i.number), [dueSoon.number, startsSoon.number]);
  assert.equal(all.later, 2);

  const one = summarizePlanning([overdue, otherConcert], today, { concert: '2027-04 Pathétique' });
  assert.deepEqual(one.overdue.map((i) => i.number), [overdue.number]);
});

test('matchConcert ignores accents and refuses ambiguous partial matches', () => {
  const concerts = planningConcerts([
    item({ milestone: '2027-07 Friends and Family', milestoneDue: '2027-07-25' }),
    item({ milestone: '2027-04 Pathétique', milestoneDue: '2027-04-03' }),
    item({ milestone: '2026-11 Fall', milestoneDue: '2026-11-13', open: false }),
  ]);
  assert.deepEqual(concerts, ['2027-04 Pathétique', '2027-07 Friends and Family']);
  assert.equal(matchConcert('pathetique', concerts), '2027-04 Pathétique');
  assert.equal(matchConcert('2027-07', concerts), '2027-07 Friends and Family');
  assert.equal(matchConcert('2027', concerts), undefined);
  assert.equal(matchConcert('fall', concerts), undefined);
});

test('formatPlanningCard stays within the embed limit and links each deliverable', () => {
  const overdue = Array.from({ length: 30 }, () => item({ title: 'x'.repeat(240), due: '2027-02-20', assignees: ['PeterYangIO'] }));
  const card = formatPlanningCard(summarizePlanning(overdue, today), {
    today, boardUrl: 'https://github.com/orgs/Redmond-Tech-Orchestra/projects/2', boardTitle: 'Concert Planning', hidden: 2,
  });
  assert.ok(card.description.length <= 4096);
  assert.match(card.description, /\*\*Overdue: 30\*\*/);
  assert.match(card.description, /\.\.\.and \d+ more on the board/);
  assert.match(card.description, /\[#\d+ x+\]\(https:\/\/github\.com\/Redmond-Tech-Orchestra\/planning\/issues\/\d+\)/);
  assert.match(card.description, /9 days late\) · 2027-04 Pathétique/);
  assert.match(card.description, /2 items hidden/);
  assert.equal(card.color, 0xd73a49);

  const empty = formatPlanningCard(summarizePlanning([], today), {
    today, boardUrl: 'https://example.test', boardTitle: 'Concert Planning', concert: '2027-04 Pathétique',
  });
  assert.equal(empty.title, 'Concert planning: 2027-04 Pathétique');
  assert.match(empty.description, /^Nothing overdue, active, or due in the next 14 days\./);
});
