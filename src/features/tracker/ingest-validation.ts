import { TRACKER_SWIMLANE_DATE } from '../../config.js';
import type { TrackerEvent } from './store.js';

export function normalizeImportedOwners(inputs: { name?: string; id?: string }[]) {
  const owners: typeof inputs = [];
  const warnings: string[] = [];
  for (const { name, id } of inputs) {
    const names = name?.split(',').map((part) => part.trim()).filter(Boolean) ?? [];
    if (id?.trim() && names.length > 1) {
      warnings.push(`Ignored combined owner "${name}" with one Discord ID. Provide one name per ID.`);
      continue;
    }
    if (names.length === 0 && id?.trim()) owners.push({ id });
    for (const part of names) {
      if (/^speaker[\s_-]*#?\d+$/i.test(part)) {
        warnings.push(`Ignored transcript label "${part}" as an owner.`);
      } else {
        owners.push({ name: part, id });
      }
    }
  }
  return { owners, warnings };
}

export function findImportEventConflict(
  description: string,
  selected: TrackerEvent,
  events: TrackerEvent[],
): TrackerEvent | undefined {
  const normalize = (text: string) => ` ${text.toLowerCase().replace(/[\W_]+/g, ' ').trim()} `;
  const matches = (name: string) => name.trim().length >= 4 && normalize(description).includes(normalize(name));
  if (matches(selected.name)) return undefined;
  return events.find((event) => event.id !== selected.id && event.date !== TRACKER_SWIMLANE_DATE && matches(event.name));
}
