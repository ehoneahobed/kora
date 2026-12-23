import type { ArgsDef, CommandDef, SubCommandsDef } from 'citty'
import { CliError } from '../errors'

/**
 * Stops at a yes/no flag whose value isn't `true` or `false`, before the command runs. citty takes
 * every value but `false` as a yes, so `kora deploy --prod=no` would deploy to production.
 */
export async function refuseUnclearFlags<T extends ArgsDef = ArgsDef>(
	main: CommandDef<T>,
	rawArgs: readonly string[],
): Promise<void> {
	const flags = await yesNoFlags(main as CommandDef, rawArgs)
	for (const [index, arg] of rawArgs.entries()) {
		if (arg === '--') return
		const [, dashes, name = '', value] = /^(-+)([^=]*)(?:=(.*))?$/s.exec(arg) ?? []
		if (!dashes) continue
		// `-abc` is three flags, and the value belongs to the last one.
		const written = dashes === '-' ? name.slice(-1) : name
		const isNo = dashes !== '-' && written.startsWith('no-')
		if (!flags.has(plain(isNo ? written.slice(3) : written))) continue
		const yes = isNo ? `--${written.slice(3)}` : `${dashes}${name}`
		const no = dashes === '-' ? 'leave it out' : `write --no-${isNo ? written.slice(3) : written}`
		// `--no-sync=false` could be meant either way.
		if (value !== undefined && value !== 'true' && (value !== 'false' || isNo))
			throw unclear(arg, yes, no)
		const next = rawArgs[index + 1]
		if (value === undefined && next !== undefined && /^(no|yes)$/i.test(next))
			throw unclear(`${arg} ${next}`, yes, no)
	}
}

function unclear(typed: string, yes: string, no: string): CliError {
	return new CliError(`"${typed}" isn't clear. For yes, write ${yes}. For no, ${no}.`)
}

/** The names of the yes/no flags of the command being run, and of those it is part of. */
async function yesNoFlags(main: CommandDef, rawArgs: readonly string[]): Promise<Set<string>> {
	const names = new Set<string>()
	const words = rawArgs.filter((arg) => !arg.startsWith('-'))
	let command: CommandDef | undefined = main
	while (command) {
		const args = ((await resolved(command.args)) ?? {}) as ArgsDef
		for (const [name, definition] of Object.entries(args)) {
			if (definition.type !== 'boolean') continue
			for (const known of [name, ...[definition.alias ?? []].flat()]) names.add(plain(known))
		}
		const subCommands: SubCommandsDef | undefined = await resolved(command.subCommands)
		const word = words.shift()
		command = word === undefined ? undefined : await resolved(subCommands?.[word])
	}
	return names
}

/** citty lets each part of a command be a value, a promise, or a function giving either. */
async function resolved<T>(
	value: T | Promise<T> | (() => T) | (() => Promise<T>) | undefined,
): Promise<T | undefined> {
	return typeof value === 'function' ? await (value as () => T | Promise<T>)() : await value
}

/** citty reads `--dryRun` and `--dry-run` as the same flag. */
function plain(name: string): string {
	return name.replace(/-/g, '').toLowerCase()
}
