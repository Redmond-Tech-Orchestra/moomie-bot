/**
 * Eventbrite analytics — LLM-driven write/run/observe loop.
 *
 * Shape:
 *   chat LLM (fast model) decides this question warrants analytics
 *     → calls `analyze_eventbrite({ question })`
 *       → this module: loops up to MAX_ITERATIONS, each iteration is a single
 *         analytics-model call with two tools (`run_python_code`,
 *         `finalize`). The model writes code, sees stdout/stderr, decides
 *         whether to write more or finalize.
 *     → returns { answer, transcript } to chat LLM
 *   chat LLM narrates the result for the user
 *
 * The analytics model never reaches the network or process secrets — its tools only do (a)
 * "run this python", which goes through the stripped-env runner, and (b)
 * "finalize", which just returns text.
 */

import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { generateText, stepCountIs, hasToolCall, tool } from 'ai';
import { z } from 'zod';
import { EVENTBRITE_DATA_DIR } from '../../config.js';
import { getModel, hasLlmKey } from '../../llm.js';
import { createLogger } from '../../logger.js';
import { runPython } from '../sandbox/python-runner.js';
import { listActiveEvents } from './live.js';
import { eventbriteKernelPrelude } from './python-kernels.js';
import { snapshotEvent } from './snapshot.js';

const log = createLogger('Eventbrite.analyze');

const MAX_ITERATIONS = 25;
const PYTHON_TIMEOUT_MS = 60_000;

// ─── Schema doc (embedded in Pro's prompt) ───────────────────────────────────

const SCHEMA_DOC = `
# Eventbrite archive layout

The archive lives at the absolute path provided to your code in the
\`EVENTBRITE_DATA_DIR\` environment variable (also passed at runtime as a
literal string you can read with \`os.environ['EVENTBRITE_DATA_DIR']\`).

Directory tree:

    {EVENTBRITE_DATA_DIR}/
      events/
        {event_id}/
          _meta.json
          event.json
          attendees.json
          orders.json
          ticket_classes.json
          description.json
          structured_content.json     (may be absent)
          questions.json              (may be absent)
          canned_questions.json       (may be absent)
          display_settings.json       (may be absent)
          reports/
            sales.json                (may be absent)
            attendees.json            (may be absent)
            traffic_conversion.json   (may be absent)

## File contents

- **_meta.json**: \`{ event_id, event_name, event_end, synced_at, frozen,
  sync_count, attendee_count, order_count }\`. Use this to enumerate events
  cheaply (\`glob('events/*/_meta.json')\`).

- **event.json**: Raw Eventbrite event blob with expansions. Notable fields:
  \`id\`, \`name.text\`, \`start.utc\`, \`start.local\`, \`start.timezone\`,
  \`end.utc\`, \`url\`, \`series_id\`, \`is_series\`, \`venue\` (when
  expanded), \`organizer\`, \`ticket_classes\` (with \`quantity_sold\`,
  \`quantity_total\`, \`cost.major_value\`), \`logo.url\` (event banner),
  \`category\` and \`subcategory\`, \`music_properties\` (door_time,
  presented_by, age_restriction), \`refund_policy\` (refund window/terms
  — useful when reconciling refunded orders), and \`ticket_availability\`
  (aggregate sales/availability snapshot across all ticket classes at
  the time of sync).

- **attendees.json**: Envelope \`{ source, retrieved_at, object_count, items: [...] }\`.
  Each attendee item has:
    - \`id\`, \`order_id\`, \`event_id\`, \`ticket_class_id\`, \`ticket_class_name\`
    - \`status\` — Title-Case display string. Per Eventbrite's API blueprint
      the field falls into one of two filter buckets:
        * "attending" bucket: \`'Attending'\` (registered, not yet scanned)
          or \`'Checked In'\` (scanned at the door).
        * "not_attending" bucket: \`'Not Attending'\` or \`'Deleted'\`
          (refunded, cancelled, or removed by the organizer).
      The snapshot intentionally pulls **all** of these (no \`?status=\`
      filter at fetch time) so the frozen archive is complete. Always
      inspect distinct values before assuming — e.g.
      \`Counter(a['status'] for a in items)\`.
    - \`checked_in\` (boolean) — perfectly correlates with
      \`status == 'Checked In'\`; prefer this field for
      "actually showed up" checks.
    - \`refunded\`, \`cancelled\` (booleans) — true for rows in the
      not_attending bucket; false for active registrations.
    - \`profile\`: \`{ name, first_name, last_name, email, ... }\` — PII, handle carefully
    - \`costs\`: \`{ base_price.major_value, gross.major_value, eventbrite_fee.major_value, ... }\`
    - \`barcodes\`: list of \`{ barcode, status ('unused'|'used'|'refunded'|'unpaid'),
      created, changed, checkin_type }\` — \`status='used'\` means checked in;
      \`changed\` is the scan timestamp.
    - \`answers\`: list of \`{ question, answer, type, question_id }\` for custom
      registration questions.
    - \`created\`, \`changed\`: ISO timestamps.

  ## Counting attendance correctly (READ THIS)

  The word "attendees" is ambiguous and routinely misleading. Always be
  precise about which figure you mean:

  - **Tickets issued / registered**: rows where
    \`status in ('Attending', 'Checked In')\` — i.e. neither refunded nor
    cancelled. This is what Eventbrite labels "attendees" in its
    dashboard.
  - **Actually attended (door scans)**: rows where \`checked_in == True\`
    (equivalently \`status == 'Checked In'\`).
  - **No-shows / didn't show up**: rows where
    \`status == 'Attending'\` (registered but never scanned at the door).
    Counter-intuitive but critical: once someone checks in, their status
    flips from \`'Attending'\` to \`'Checked In'\`, so rows still labelled
    \`'Attending'\` after the event are precisely the no-shows. Across our
    archive this is typically ~half of registrants.
  - **Refunded / cancelled**: rows where \`refunded == True\` or
    \`cancelled == True\` (status \`'Not Attending'\` or \`'Deleted'\`).
    Exclude these from any registration or revenue total.
  - **Do NOT** filter by \`status == 'Attending'\` and call that the total —
    that excludes the people who actually showed up (\`'Checked In'\`).

  ### Mapping user language to the right column

  When the user's question uses informal words, default to this mapping
  unless they're clearly asking about the registration funnel:

  - "people", "customers", "audience", "folks who came",
    "people who showed up", "attended", "turnout"
    → \`checked_in == True\` (actually walked through the door).
  - "attendees" (used explicitly), "registrants", "tickets sold",
    "sign-ups"
    → registered set: \`status in ('Attending', 'Checked In')\`.
  - "showed up rate", "attendance rate", "% who came"
    → numerator \`checked_in == True\`, denominator registered set.
  - "no-show rate"
    → numerator \`status == 'Attending'\` (post-event), denominator
    registered set.

  ### Distinguishing ticket classes

  Ticket names are NOT guaranteed to be unique within an event. For example,
  an event may have multiple classes named "ADA Seating" with different
  prices (e.g. one free, one $10).

  - **Always group by \`ticket_class_id\`** (or a combination of name and price)
    rather than just \`ticket_class_name\` to avoid collapsing distinct tiers.
  - When presenting a breakdown, include the price (from \`costs\`) if the
    names are identical or if it's relevant to the question.

  ### Don't relabel columns in output

  When presenting tabular results, keep the raw column names and status
  values as they appear in the data (\`status\`, \`'Attending'\`,
  \`'Checked In'\`, \`checked_in\`). Do **not** rename \`status\` to
  "attended" or rewrite \`'Attending'\` to "no-show" inside a results
  table — that hides the source of the number and makes the output
  un-auditable. Add a separate prose sentence explaining what the values
  mean if needed, but leave the underlying labels intact.

- **orders.json**: Envelope \`{ ..., items: [...] }\`. Each order:
    - \`id\`, \`event_id\`, \`status\` ('placed', 'refunded', ...)
    - \`first_name\`, \`last_name\`, \`email\`, \`name\` — PII
    - \`costs\`: nested money objects with \`.major_value\` (string decimal)
    - \`attendees\`: list of attendee IDs in this order
    - \`time_remaining\`, \`created\`, \`changed\`.

- **ticket_classes.json**: \`{ pagination, ticket_classes: [...] }\`. Each class has \`id\`, \`name\`,
  price (\`cost.display\`, \`cost.major_value\`), \`free\`, \`donation\`, \`hidden\`,
  \`quantity_total\`, \`quantity_sold\`, \`sales_end\`. Each date of a series carries the
  **full** set of classes; tiers a date doesn't sell are kept as hidden placeholders
  with tiny capacity and 0 sold. Ignore hidden zero-sale classes when describing
  what a date offers (\`series_overview\` does this for you).

## Multi-date runs (Eventbrite series)

A concert run with several dates is an Eventbrite **series**: one archived event per
date, all sharing \`series_id\` and usually the **same name, summary, and venue**. The
series parent itself is not archived. For example, the July 2026 Shakespeare run was
a free Thursday show and a paid Saturday show under one identical name. Dates are
told apart only by \`start\`.

- Call \`series_overview(event_id)\` first for any event with a \`series_id\` (or when
  \`events_matching(name)\` returns more than one date). Report every number per date,
  labelled with its local weekday and date (e.g. "Thu Jul 16"), plus a combined total
  only when useful.
- Never silently pick one date (e.g. "the main show" or "the larger one"). If the
  question doesn't say which date, answer for each date and say which is which.
- Each child's \`traffic_conversion.json\` holds its own copy of the series page views,
  pulled at different times. Count series page views once (\`series_traffic_totals\`),
  never summed across dates.

- **reports/sales.json**: Aggregated revenue. Top-level summary has
  \`gross\`, \`net\`, \`fees\` (Eventbrite's nested money format). Per-ticket
  breakdown under \`data\` or similar (varies — inspect first).

- **reports/attendees.json**: Aggregated attendee counts. Top-level has
  \`attendees.num_attendees\`, \`attendees.num_orders\`. \`data\` array has
  per-grouping rows (group_by=ticket → one row per ticket class).

- **reports/traffic_conversion.json**: Eventbrite dashboard traffic/conversion
  dataset from \`/organizations/{org}/reports/datasets/traffic_conversion/\`.
  Top-level envelope has \`source\`, \`retrieved_at\`, \`event_id\`, \`series_id\`,
  \`event_report\`, and \`series_report\`. Each report has \`report_event_id\`,
  \`request\`, \`last_updated\`, \`object_count\`, \`totals\`, and \`items\`.
  The report rows are grouped by \`traffic_date_daily\` and \`affiliate_category\`
  with \`traffic_pageviews__sum\`, \`attendee_quantity__sum\`, and
  \`orders_sold__sum\`. For Eventbrite series, page views usually live on the
  \`series_report\` while attendees/orders live on each child event's
  \`event_report\`; use the appropriate level for reach vs conversion analysis.

## Conventions

- All money values are returned as **strings** in Eventbrite's "major_value"
  field (e.g. \`"42.50"\`). Cast with \`Decimal\` or \`float\` as needed.
- Attendee \`costs.gross\` includes fees (a $10 ticket shows ~$12.51 gross).
  Use \`costs.base_price\` for ticket price / face value and report fees separately.
- Classify free vs paid by the **ticket class** (\`free\`/\`donation\` flags), not by
  what was paid: $0 comps on a paid class are paid-tier comps, not free tickets.
- Timestamps are ISO 8601 in UTC ("Z" suffix). Use \`datetime.fromisoformat\`
  (Python 3.11+) which handles the "Z". **Report dates and times in the event's
  local timezone** (\`start.timezone\`, Pacific for us), never UTC: an evening show
  on Jul 16 local is Jul 17 in UTC. \`to_local\`, \`local_start\`, and \`event_label\`
  do this.
- A frozen event (\`_meta.frozen == true\`) means data is immutable; safe to
  cache aggressively.

## Environment you have

- Python 3.12+ with pandas, numpy, matplotlib, json, glob, pathlib, datetime, decimal.
- **No network access available.** Don't try to call URLs.
- **No secrets in env.** \`os.environ\` only contains PATH, locale, and
  \`EVENTBRITE_DATA_DIR\`.

## Output contract

- Print results to **stdout**. Final answer should be plain text or JSON.
- For tabular results, print as Markdown table or JSON.
- Keep stdout under 64 KB (will be truncated otherwise).

## File outputs (CSV exports, chart images)

When the user asks for raw data, a download, or anything bigger than fits
in a Discord message, write it as a file to the **current working
directory** instead of dumping it to stdout. Same for charts when a
visualization communicates the answer better than prose.

**Never print ASCII bar charts, sparklines, or hand-drawn diagrams to
stdout.** If a chart would help the answer, you MUST save it as a PNG
in the cwd using matplotlib — not as printed text. Discord renders the
PNG inline; an ASCII chart looks broken there.

Chart example (save as PNG, do not print):
\`\`\`
import matplotlib.pyplot as plt
ax = df.plot.bar(x='day', y='sold', figsize=(10, 4))
ax.set_title('Daily ticket sales — Symphonic Fantasia')
plt.tight_layout()
plt.savefig('sales-symphonic-fantasia.png', dpi=150, bbox_inches='tight')
plt.close()
print('saved sales-symphonic-fantasia.png')
\`\`\`

Raw data export (save as CSV, do not dump the whole df to stdout):
\`\`\`
df.to_csv('attendees-2024.csv', index=False)
print(f'saved attendees-2024.csv ({len(df)} rows)')
\`\`\`

Files matching \`*.csv\` and \`*.png\` in cwd are collected after each run
and surfaced to the user as Discord attachments. Use descriptive,
lowercase, hyphenated filenames (\`attendees-2024.csv\`, not \`out.csv\`).
Keep each file under 5 MB. Caps: max 5 files per analysis. After
saving, print a short confirmation line (e.g. \`saved chart.png\`) — don't
repeat the data in the answer.
`.trim();

// ─── Public types ────────────────────────────────────────────────────────────

export interface AnalyzeFile {
  name: string;
  data: Buffer;
  from_iteration: number;
}

export interface AnalyzeResult {
  answer: string | null;
  summary: string | null;
  transcript: Array<{
    iteration: number;
    code?: string;
    reason?: string;
    stdout?: string;
    stderr?: string;
    exit_code?: number | null;
    duration_ms?: number;
    timed_out?: boolean;
    files_produced?: string[];
  }>;
  iterations_used: number;
  total_duration_ms: number;
  /** CSV/PNG artifacts written to the sandbox cwd, aggregated across iterations. */
  files?: AnalyzeFile[];
  error?: string;
}

export type AnalyzeProgress = (update: string) => void | Promise<void>;

// ─── Public entry point ──────────────────────────────────────────────────────

export async function analyze(question: string, context?: string, playbook?: string, onProgress?: AnalyzeProgress): Promise<AnalyzeResult> {
  const t0 = Date.now();
  const emitProgress = async (update: string): Promise<void> => {
    try {
      await onProgress?.(update);
    } catch (err) {
      log.warn('Analyze progress callback failed:', err);
    }
  };
  if (!hasLlmKey()) {
    return errorResult(t0, 'LLM API key is not set');
  }

  const dataDirAbs = resolve(EVENTBRITE_DATA_DIR);
  await emitProgress('Refreshing live Eventbrite snapshots before analysis…');
  const liveSnapshotContext = await refreshActiveEventSnapshotsForAnalysis();
  await emitProgress(liveSnapshotContext ? 'Live snapshots refreshed; starting analyst loop…' : 'No active Eventbrite snapshots needed; starting analyst loop…');

  if (!existsSync(dataDirAbs)) {
    return errorResult(t0, `Archive dir does not exist: ${dataDirAbs}. Run sync_eventbrite_archive first.`);
  }

  const systemPrompt = buildSystemPrompt(dataDirAbs);
  const playbookContext = playbook ? `Requested Eventbrite analysis playbook: ${playbook}` : null;
  const contextParts = [context, liveSnapshotContext, playbookContext].filter((part): part is string => !!part?.trim());
  const userMessage = contextParts.length
    ? `${question}\n\nAdditional context:\n${contextParts.join('\n\n')}`
    : question;

  const transcript: AnalyzeResult['transcript'] = [];
  const collectedFiles: AnalyzeFile[] = [];
  let iter = 0;
  let finalizeAnswer: string | null = null;
  let finalizeSummary: string | null = null;

  const tools = {
    run_python_code: tool({
      description:
        'Execute Python in a sandbox with read access to the Eventbrite archive at $EVENTBRITE_DATA_DIR. ' +
        'pandas/numpy preinstalled. No network. Returns stdout, stderr, exit_code, duration_ms.',
      inputSchema: z.object({
        code: z.string().describe('Python source. Print results to stdout.'),
        reason: z.string().optional().describe('Brief one-line note on what this iteration is trying to accomplish.'),
      }),
      execute: async ({ code, reason }) => {
        iter++;
        await emitProgress(`Iteration ${iter}: ${reason?.trim() || 'running Python against the archive'} (${code.length} bytes of code).`);
        const result = await runPython({
          code,
          prelude: eventbriteKernelPrelude(),
          timeoutMs: PYTHON_TIMEOUT_MS,
          env: { EVENTBRITE_DATA_DIR: dataDirAbs },
          collectFiles: { extensions: ['.csv', '.png'] },
        });

        const filesProduced: string[] = [];
        for (const f of result.files ?? []) {
          const finalName = uniqueFileName(f.name, collectedFiles);
          collectedFiles.push({ name: finalName, data: f.data, from_iteration: iter });
          filesProduced.push(finalName);
        }

        transcript.push({
          iteration: iter,
          code,
          reason,
          stdout: result.stdout,
          stderr: result.stderr,
          exit_code: result.exit_code,
          duration_ms: result.duration_ms,
          timed_out: result.timed_out,
          files_produced: filesProduced.length ? filesProduced : undefined,
        });

        log.info(
          `iter=${iter} code=${code.length}b exit=${result.exit_code} dur=${result.duration_ms}ms stdout=${result.stdout.length}b stderr=${result.stderr.length}b files=${filesProduced.length}${result.timed_out ? ' TIMED_OUT' : ''}`,
        );

        await emitProgress(
          `Iteration ${iter} finished: exit=${result.exit_code}, ${(result.duration_ms / 1000).toFixed(1)}s, stdout=${result.stdout.length}b, stderr=${result.stderr.length}b${filesProduced.length ? `, files=${filesProduced.join(', ')}` : ''}.`,
        );

        return {
          exit_code: result.exit_code,
          stdout: result.stdout,
          stderr: result.stderr,
          duration_ms: result.duration_ms,
          timed_out: result.timed_out,
          stdout_truncated: result.stdout_truncated,
          stderr_truncated: result.stderr_truncated,
          files_produced: filesProduced,
        };
      },
    }),
    finalize: tool({
      description: 'Submit the final natural-language answer to the question. Call this when you have what you need.',
      inputSchema: z.object({
        answer: z.string().describe("The final answer to the user's question."),
        summary: z.string().optional().describe('Brief note on what you did to arrive at this.'),
      }),
      execute: async ({ answer, summary }) => {
        await emitProgress('Finalizing Eventbrite analysis answer…');
        finalizeAnswer = answer ?? null;
        finalizeSummary = summary ?? null;
        return { ok: true };
      },
    }),
  };

  try {
    await emitProgress(`Starting Eventbrite analyst loop (up to ${MAX_ITERATIONS} iterations)…`);
    const result = await generateText({
      model: getModel('extract'),
      system: systemPrompt,
      prompt: userMessage,
      tools,
      stopWhen: [stepCountIs(MAX_ITERATIONS), hasToolCall('finalize')],
    });

    const iterationsUsed = result.steps?.length ?? iter;

    if (finalizeAnswer !== null) {
      return finishResult(t0, transcript, iterationsUsed, finalizeAnswer, finalizeSummary, collectedFiles);
    }

    // Model produced a plain-text answer without calling finalize.
    const text = result.text?.trim();
    if (text) {
      return finishResult(t0, transcript, iterationsUsed, text, null, collectedFiles);
    }

    return finishResult(
      t0, transcript, iterationsUsed, null, null, collectedFiles,
      `Hit max iterations (${MAX_ITERATIONS}) without finalizing`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error('Eventbrite analyze call failed:', err);
    return finishResult(t0, transcript, iter, null, null, collectedFiles, `LLM call failed: ${msg}`);
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function buildSystemPrompt(dataDirAbs: string): string {
  return `You are a data analyst assistant for the Redmond Tech Orchestra's Eventbrite archive.

A user has asked a question that requires analysis over the archive on disk. You have two tools:

1. **run_python_code(code, reason?)** — runs Python in a sandbox. \`os.environ['EVENTBRITE_DATA_DIR']\` is set to:
   \`${dataDirAbs}\`
   You see only stdout/stderr/exit_code back. No network. pandas/numpy preinstalled.
  A trusted helper module is preloaded: \`eventbrite_kernels\`. Use the fixed kernels for recurring calculations.
  If a broader analysis includes a projection, sales pace comparison, check-in rate or oversell target,
  call the corresponding kernel and report its result. Do not reimplement or estimate these calculations.

2. **finalize(answer, summary?)** — submit your final natural-language answer.

Iterate as needed (up to ${MAX_ITERATIONS} iterations): write code, observe stdout/stderr, refine.
When you have enough to answer, call finalize.

Active/live events may also appear in the archive with \`_meta.frozen == false\` and a recent
\`_meta.synced_at\`. Those are current read-only snapshots captured immediately before this
analysis. Use them for questions about current ticket sales, registration pace, source/affiliate
mix, or comparisons between live events and historical frozen events.

Default analysis behavior for active/upcoming events:
- Compare current events to historical baselines at the same t-minus point, not only against final totals.
- Split free, paid, reserved, donation, and ADA tickets before drawing conclusions.
- For Eventbrite series, use series-level page views for reach and child event orders/tickets for conversion.
- For multi-date runs, start with \`series_overview\` and keep every figure per date (see "Multi-date runs").
- Decompose performance into reach/page views, order conversion, and ticket conversion.
- Treat paid-ticket curves as more backloaded than free-ticket curves; paid shortfalls around 4 weeks out are softer warnings than free-ticket shortfalls.
- A live event's current count is **not** its final count. \`registration_curve\` returns \`final: None\`
  and \`future: True\` marks until the event ends; never read a curve that stops at the snapshot as
  "flattened". Use the fixed projection kernel, not a velocity extrapolation. Also check \`sales_end\` and
  remaining capacity on each tier, since a sold-out or closed tier stops growing for that reason.
- Active-status counts use each ticket's current status, so historical counts at a past cutoff
  exclude tickets that were later cancelled.

Standard charts (use these instead of writing matplotlib, so the same question gives the same chart).
Each saves a PNG in cwd and returns the numbers it plotted; quote those numbers so the text matches the chart.
Keep the defaults unless the user asks otherwise. Only hand-write a chart when no standard chart fits.
\`concerts\`/\`spec\` take name fragments (e.g. \`"origins"\`) or event ids and resolve to whole concerts, but charts and
projections show each date of a multi-date run separately, measured from that date's own start.
- **Sales pace / velocity / "compare to previous concerts at the same point in time"** →
  \`chart_sales_pace(concerts, buckets=("all", "paid"), days=60)\`, e.g.
  \`chart_sales_pace(["origins", "shakespeare", "symphonic fantasia", "tchaik"])\`. Quote \`at_reference\` and
  \`velocity_7d_at_reference\` from its \`panels\`.
- **Projection / "will we hit the target" / "when will it sell out"** → \`sales_projection(spec)\` or \`chart_sales_projection(spec)\`.
  Fixed ramp-percentage method: comparables default to the 3 most recent ended concerts with 500+ tickets
  (\`default_comparables\`), free and paid projected separately, band = min..max across comparables, capped at
  capacity. For named tiers, pass \`by_ticket_class=True\`. If the user wants other comparables, pass \`comparables=\`.
- **Historical attendance and seat targets** → \`attendance_rates(concerts=None)\` and
  \`oversell_recommendation(seat_capacity, target_fill_pct, tier, concerts=None)\`.
- **Daily sales / sales per day by ticket type** → \`chart_daily_sales(spec, days=30)\`.
- **Sources / affiliate links / referral codes / "where are sales coming from"** → \`chart_sources(spec)\`
  (top 10 codes by bucket, plus last 7 days vs the 7 before).
- **Check-in timing / early vs on time vs late** → \`chart_checkin_timing(concerts)\`
  (early = >15 min before start, on time = 15 min before to 5 min after, late = >5 min after).
- **Repeat customers / returning audience** → \`chart_repeat_customers()\` (matched by email; counts only).
- **General "how are sales going" update** → \`sales_report(spec)\`, which runs the fixed set above and returns a
  ready summary. (Users can also run this directly with \`/sales-report\`.)

Useful helper imports:
\`from eventbrite_kernels import event_ids, meta, event, events_matching, series_overview, concert, default_comparables, sales_pace, chart_sales_pace, sales_projection, chart_sales_projection, daily_sales, chart_daily_sales, source_breakdown, chart_sources, checkin_timing, chart_checkin_timing, repeat_customers, chart_repeat_customers, sales_report, active_attendees, ticket_classes, ticket_bucket_summary, registration_curve, registrations_by_period, traffic_totals, series_children, series_traffic_totals, tminus_days, cutoff_at_tminus, snapshot_time, to_local, local_start, event_label\`

Be concise. Don't print enormous dataframes; aggregate first. For raw data
the user can take away, write a CSV file to the current directory rather
than dumping to stdout. **If a chart is needed, save it as a PNG with
matplotlib — NEVER print an ASCII bar chart, sparkline, or text-art
diagram.** Files written to cwd are auto-attached to the reply.

${SCHEMA_DOC}`;
}

export async function refreshActiveEventSnapshotsForAnalysis(): Promise<string | null> {
  try {
    const activeEvents = await listActiveEvents();
    if (activeEvents.length === 0) return null;

    const refreshed: string[] = [];
    const failed: string[] = [];

    for (const event of activeEvents) {
      try {
        const result = await snapshotEvent(event.id);
        refreshed.push(`${result.event_name} (${result.event_id}, synced ${result.attendee_count} attendee rows, ${result.order_count} orders)`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failed.push(`${event.name} (${event.id}): ${msg}`);
        log.warn(`Live snapshot failed for ${event.id} (${event.name}):`, err);
      }
    }

    return [
      refreshed.length ? `Live Eventbrite snapshots refreshed for this analysis:\n${refreshed.map((s) => `- ${s}`).join('\n')}` : '',
      failed.length ? `Live Eventbrite snapshots that failed:\n${failed.map((s) => `- ${s}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n') || null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Failed to list active Eventbrite events for analysis:', err);
    return `Could not refresh active Eventbrite snapshots before analysis: ${msg}`;
  }
}

function finishResult(
  t0: number,
  transcript: AnalyzeResult['transcript'],
  iterations: number,
  answer: string | null,
  summary: string | null,
  files: AnalyzeFile[],
  error?: string,
): AnalyzeResult {
  return {
    answer,
    summary,
    transcript,
    iterations_used: iterations,
    total_duration_ms: Date.now() - t0,
    files: files.length ? files : undefined,
    error,
  };
}

function uniqueFileName(name: string, existing: AnalyzeFile[]): string {
  if (!existing.some((e) => e.name === name)) return name;
  const dot = name.lastIndexOf('.');
  const base = dot >= 0 ? name.slice(0, dot) : name;
  const ext = dot >= 0 ? name.slice(dot) : '';
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}${ext}`;
    if (!existing.some((e) => e.name === candidate)) return candidate;
  }
  return `${base}-${Date.now()}${ext}`;
}

function errorResult(t0: number, error: string): AnalyzeResult {
  return {
    answer: null,
    summary: null,
    transcript: [],
    iterations_used: 0,
    total_duration_ms: Date.now() - t0,
    error,
  };
}
