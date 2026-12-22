import { CLI_NOT_INSTALLED_CODE } from '../shared/cli-installation.ts'
import { parseArgs } from './args.ts'
import { StudioCliRpcError } from './client.ts'
import { COMMANDS } from './commands/index.ts'
import { USAGE } from './format.ts'

const main = async () => {
  const args = parseArgs(process.argv.slice(2))
  const { command, flags } = args
  if (command === 'help' || flags.help === true || flags.h === true) {
    console.log(USAGE)
    return
  }
  const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined
  if (!handler) {
    throw new Error(`Unknown command "${command}". Run "studio --help" for usage.`)
  }
  const json = flags.json === true
  await handler({
    ...args,
    out: (data, human) => {
      if (json) console.log(JSON.stringify(data, null, 2))
      else human()
    },
    exit: (code) => {
      process.exitCode = code
    },
  })
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`Error: ${message}\n`)
  if (
    error instanceof StudioCliRpcError &&
    error.code === CLI_NOT_INSTALLED_CODE &&
    error.install_hint &&
    !message.includes(error.install_hint)
  ) {
    process.stderr.write(`Install hint: ${error.install_hint}\n`)
  }
  process.exitCode = 1
})
