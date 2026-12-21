import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import type { CommandContext } from '../../types.js';
import { EVENTBRITE_DATA_DIR } from '../../config.js';
import { createLogger } from '../../logger.js';
import { runPython } from '../sandbox/python-runner.js';
import { refreshActiveEventSnapshotsForAnalysis } from './analyze.js';
import { eventbriteKernelPrelude } from './python-kernels.js';

const log = createLogger('Eventbrite.report');

export const name = 'sales-report';
export const description = 'Standard Eventbrite sales report with fixed charts';

const DISCORD_LIMIT = 1900;

/**
 * Runs the fixed `sales_report` kernel: same charts and summary every time, no
 * LLM choices. The concert name is passed as data, never interpolated as code.
 */
export async function execute(ctx: CommandContext, args: string): Promise<void> {
  await ctx.deferReply();

  const dataDir = resolve(EVENTBRITE_DATA_DIR);
  if (!existsSync(dataDir)) {
    await ctx.editReply('The Eventbrite archive is empty. Run an Eventbrite sync first.');
    return;
  }

  await refreshActiveEventSnapshotsForAnalysis();

  const spec = args.trim();
  const code = [
    'import json, sys',
    'from eventbrite_kernels import sales_report',
    `spec = json.loads(${JSON.stringify(JSON.stringify(spec))}) or None`,
    'try:',
    '    report = sales_report(spec)',
    'except ValueError as err:',
    '    print(json.dumps({"error": str(err)}))',
    '    sys.exit(0)',
    'print(json.dumps({"summary": report["summary"], "files": report["files"]}))',
  ].join('\n');

  const result = await runPython({
    code,
    prelude: eventbriteKernelPrelude(),
    env: { EVENTBRITE_DATA_DIR: dataDir },
    collectFiles: { extensions: ['.png'], maxFiles: 5 },
  });

  let parsed: { summary?: string; files?: string[]; error?: string };
  try {
    parsed = JSON.parse(result.stdout.trim().split('\n').pop() || '{}');
  } catch {
    parsed = {};
  }

  if (result.exit_code !== 0 || (!parsed.summary && !parsed.error)) {
    log.error(`sales_report failed (exit=${result.exit_code}, timed_out=${result.timed_out}): ${result.stderr.slice(-2000)}`);
    await ctx.editReply('Sorry, the sales report failed to run. The error has been logged.');
    return;
  }
  if (parsed.error) {
    await ctx.editReply(`Couldn't pick a concert: ${parsed.error}`);
    return;
  }

  const order = new Map((parsed.files ?? []).map((f, i) => [f, i]));
  const files = (result.files ?? []).sort((a, b) => (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99));
  const summary = parsed.summary!.length > DISCORD_LIMIT ? `${parsed.summary!.slice(0, DISCORD_LIMIT)}…` : parsed.summary!;

  if (ctx.replyWithFiles && files.length) {
    await ctx.replyWithFiles(summary, files);
  } else {
    await ctx.editReply(files.length ? `${summary}\n\n(Charts are only available in Discord.)` : summary);
  }
}
