import { REST, Routes } from 'discord.js';
import { loadCommands } from './commands/slash-commands.js';
import { commandsHash, needsRegistration, registrationStatePath, saveRegistration } from './command-registration.js';
import { DISCORD_CLIENT_ID, DISCORD_GUILD_ID } from './config.js';
import 'dotenv/config';

// Runs on every container start (see Dockerfile CMD). Discord is only called when the
// command definitions differ from the last successful registration, or when forced with
// FORCE_DEPLOY_COMMANDS=1 / --force (e.g. after editing commands in the developer portal).
const commands = await loadCommands();
const commandData = commands.map((c) => c.data.toJSON());

const clientId = DISCORD_CLIENT_ID;
const guildId = DISCORD_GUILD_ID;
const force = process.env.FORCE_DEPLOY_COMMANDS === '1' || process.argv.includes('--force');
const statePath = registrationStatePath();
const hash = commandsHash(commandData, clientId, guildId);

if (!needsRegistration(hash, statePath, force)) {
  console.log(`Slash commands unchanged since last registration (${commandData.length} commands); skipping. Set FORCE_DEPLOY_COMMANDS=1 to re-register.`);
} else {
  const rest = new REST().setToken(process.env.DISCORD_TOKEN!);
  try {
    // Register globally (works in DMs + all servers)
    console.log(`Registering ${commandData.length} global commands...`);
    await rest.put(
      Routes.applicationCommands(clientId),
      { body: commandData }
    );
    console.log('Global commands registered.');

    // Clear any leftover guild-scoped commands (they cause duplicates)
    if (guildId) {
      await rest.put(
        Routes.applicationGuildCommands(clientId, guildId),
        { body: [] }
      );
      console.log(`Cleared guild commands from ${guildId}.`);
    }

    try {
      saveRegistration(hash, statePath);
    } catch (err) {
      console.warn('Registered commands but could not save registration state; will re-register next start:', err);
    }
  } catch (err) {
    console.error('Failed to register commands:', err);
  }
}
