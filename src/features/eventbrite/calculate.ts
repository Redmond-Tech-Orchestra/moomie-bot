import { resolve } from 'node:path';
import { z } from 'zod';
import { EVENTBRITE_DATA_DIR } from '../../config.js';
import { createLogger } from '../../logger.js';
import { runPython } from '../sandbox/python-runner.js';
import { refreshActiveEventSnapshotsForAnalysis } from './analyze.js';
import { EVENTBRITE_CALCULATION_PY, eventbriteKernelPrelude } from './python-kernels.js';

const log = createLogger('Eventbrite.calculate');
const concert = z.string().trim().min(1).max(200).describe('Concert name fragment or Eventbrite event ID.');
const concerts = z.array(concert).min(1).max(12);
const chart = z.boolean().optional().describe('Set true when the user requests a chart or graph.');

export const eventbriteCalculationSchema = z.discriminatedUnion('calculation', [
  z.object({
    calculation: z.literal('projection'),
    concert,
    comparables: concerts.optional().describe('Use only if the user specifies historical comparables.'),
    by_ticket_class: z.boolean().optional().describe('Set true for named tiers, such as Premium vs Premium Lite.'),
    chart,
  }),
  z.object({
    calculation: z.literal('sales_pace'),
    concerts,
    bucket: z.enum(['all', 'free', 'paid', 'paid_or_reserved', 'ada_free', 'ada_paid', 'reserved', 'donation']).optional(),
    days: z.number().int().min(1).max(120).optional().describe('Lookback window in days. Defaults to 60.'),
    chart,
  }),
  z.object({
    calculation: z.literal('attendance_rates'),
    concerts: concerts.optional().describe('Historical concerts to use. Omit for all settled archived concerts.'),
  }),
  z.object({
    calculation: z.literal('oversell'),
    seat_capacity: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    target_fill_pct: z.number().gt(0).max(100).describe('Percentage from 0 to 100, e.g. 85, not 0.85.'),
    tier: z.enum(['ga', 'premium', 'free', 'paid', 'ada_free', 'ada_paid'])
      .describe('GA is non-ADA free; premium is non-ADA paid. Free and paid include ADA.'),
    concerts: concerts.optional().describe('Historical concerts to use. Omit for all settled archived concerts.'),
  }),
]);

export async function calculateEventbrite(args: unknown, files: { name: string; data: Buffer }[]): Promise<string> {
  const parsed = eventbriteCalculationSchema.safeParse(args);
  if (!parsed.success) {
    return JSON.stringify({ error: `Invalid Eventbrite calculator input: ${z.prettifyError(parsed.error)}` });
  }
  const input = parsed.data;
  const live = input.calculation === 'projection' || input.calculation === 'sales_pace';
  try {
    const snapshotStatus = live ? await refreshActiveEventSnapshotsForAnalysis() : null;
    const result = await runPython({
      code: EVENTBRITE_CALCULATION_PY,
      prelude: eventbriteKernelPrelude(),
      env: {
        EVENTBRITE_DATA_DIR: resolve(EVENTBRITE_DATA_DIR),
        EVENTBRITE_CALCULATION: JSON.stringify(input),
      },
      collectFiles: live && input.chart ? { extensions: ['.png'], maxFiles: 1 } : undefined,
    });
    if (result.exit_code !== 0 || result.stdout_truncated) {
      log.error(`Eventbrite ${input.calculation} failed (exit=${result.exit_code}, timed_out=${result.timed_out}, truncated=${result.stdout_truncated}): ${result.stderr.slice(-2000)}`);
      return JSON.stringify({ error: 'The Eventbrite calculator could not return a result.' });
    }
    const data: unknown = JSON.parse(result.stdout);
    files.push(...(result.files ?? []));
    return JSON.stringify({ calculation: input.calculation, result: data, snapshot_status: snapshotStatus });
  } catch (err) {
    log.error(`Eventbrite ${input.calculation} failed:`, err);
    return JSON.stringify({ error: 'The Eventbrite calculator failed to run.' });
  }
}
