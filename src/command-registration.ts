import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** File holding the hash of the last command set registered with Discord (on the persistent data volume). */
export function registrationStatePath(): string {
  const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'moomie.db');
  return path.join(path.dirname(dbPath), 'registered-commands.sha256');
}

/** Hash of exactly what gets sent to Discord, so any change to a command's definition is detected. */
export function commandsHash(commandData: unknown[], clientId: string, guildId?: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ clientId, guildId: guildId || null, commands: commandData }))
    .digest('hex');
}

export function needsRegistration(hash: string, statePath: string, force = false): boolean {
  if (force) return true;
  try {
    return fs.readFileSync(statePath, 'utf8').trim() !== hash;
  } catch {
    return true;
  }
}

export function saveRegistration(hash: string, statePath: string): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${hash}\n`);
}
