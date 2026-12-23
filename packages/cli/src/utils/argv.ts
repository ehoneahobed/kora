/**
 * Options that take a value, per command that also has subcommands. citty picks a command's
 * subcommand as its first argument without a leading dash, so `kora deploy --platform fly` would
 * be read as a subcommand named `fly`. Writing such options as `--name=value` avoids that.
 */
const VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
	deploy: ['platform', 'app', 'region'],
	cloud: [],
}

/**
 * Joins `--option value` into `--option=value` for the options above, and `--flag true|false` for any
 * flag of those commands: citty would read only the flag, and take `--confirm false` as a yes.
 */
export function foldOptionValues(argv: readonly string[]): string[] {
	const command = argv.find((arg) => !arg.startsWith('-'))
	const names = command ? VALUE_OPTIONS[command] : undefined
	if (!names) return [...argv]
	const folded: string[] = []
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] ?? ''
		const next = argv[index + 1]
		const takesNext =
			next !== undefined &&
			(names.some((name) => arg === `--${name}`)
				? !next.startsWith('-')
				: /^--[\w-]+$/.test(arg) && (next === 'true' || next === 'false'))
		if (takesNext) {
			folded.push(`${arg}=${next}`)
			index += 1
		} else {
			folded.push(arg)
		}
	}
	return folded
}

interface CommandTree {
	readonly [name: string]: CommandTree
}

/** Commands made of subcommands, whose flags may be written before the subcommand's name. */
const SUBCOMMANDS: CommandTree = {
	deploy: { status: {}, rollback: {}, restart: {}, logs: {} },
	cloud: { repo: { connect: {}, disconnect: {}, 'auto-deploy': {} } },
}

/**
 * Moves flags written before a subcommand behind it: citty gives those to the parent command, so
 * `kora deploy --json status` would drop `--json` without a word. What follows the subcommand keeps
 * its order. Run it after foldOptionValues, which ties each value to its flag.
 */
export function flagsAfterSubcommand(argv: readonly string[]): string[] {
	let last = argv.findIndex((arg) => !arg.startsWith('-'))
	let level = SUBCOMMANDS[argv[last] ?? '']
	if (!level) return [...argv]
	for (let index = last + 1; level && index < argv.length; index += 1) {
		const arg = argv[index] ?? ''
		if (arg.startsWith('-')) continue
		level = level[arg]
		if (level) last = index
	}
	const path = argv.slice(0, last + 1)
	return [
		...path.filter((arg) => !arg.startsWith('-')),
		...argv.slice(last + 1),
		...path.filter((arg) => arg.startsWith('-')),
	]
}
