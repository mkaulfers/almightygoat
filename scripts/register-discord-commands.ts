import { discordApplicationId, syncDiscordCommands } from '../src/server/discord-commands.ts'

async function main() {
  const [mode = 'all', ...extra] = process.argv.slice(2)
  if (extra.length || (mode !== 'all' && mode !== 'entry-point' && mode !== 'goat')) {
    throw new Error('Use discord:register, discord:register:launch or discord:register:goat.')
  }

  const applicationId = discordApplicationId(process.env)
  const botToken = process.env.DISCORD_BOT_TOKEN?.trim()
  if (!applicationId || !botToken) {
    throw new Error('Set DISCORD_BOT_TOKEN and either DISCORD_CLIENT_ID or VITE_DISCORD_CLIENT_ID in .env.')
  }

  console.log(`Registering global commands for Discord application ${applicationId}`)
  const { entryPoint, launchCommand } = await syncDiscordCommands({ applicationId, botToken, mode })
  if (entryPoint !== 'skipped') console.log(`Activity entry point "launch" ${entryPoint}`)
  if (launchCommand !== 'skipped') console.log(`Slash command /goat ${launchCommand}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
