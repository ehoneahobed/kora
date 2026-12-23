import type { ArgsDef, CommandDef, SubCommandsDef } from 'citty'
import { CliError } from '../errors'

/** One option of a command: its name there, and whether it takes a value or is a yes or no. */
interface Option {
	name: string
	yesNo: boolean
}

/** Options by every way of writing them: name, alias, and `--dryRun` for `--dry-run`. */
type Options = Map<string, Option>

/**
 * Rewrites what was typed so that citty reads it as it was meant, from the commands' own
 * definitions. By itself citty:
 * - picks a subcommand as the first word without a dash, so `--platform fly` names one called `fly`;
 * - gives a flag written before a subcommand to the parent command, which drops it;
 * - takes every value but `false` as a yes, so `kora deploy --prod=no` would deploy to production.
 *
 * A yes/no flag that isn't clear is refused here, before anything runs.
 */
export async function readArgs<T extends ArgsDef = ArgsDef>(
	main: CommandDef<T>,
	argv: readonly string[],
): Promise<string[]> {
	const { path, command, options, rest } = await findCommand(main as CommandDef, argv)
	const takesWord = Object.values(await argsOf(command)).some((arg) => arg.type === 'positional')
	const answers = new Map<string, boolean>()
	const read: string[] = []

	for (let index = 0; index < rest.length; index += 1) {
		const arg = rest[index] ?? ''
		const next = rest[index + 1]
		if (arg === '--') return [...path, ...read, ...rest.slice(index)]
		const flag = parseFlag(arg, options)
		if (!flag) {
			read.push(arg)
			continue
		}
		const { option, value, saysNo, others } = flag
		if (!option.yesNo) {
			// An empty value can't be joined: citty would take the next argument for it.
			const joins = value === undefined && next && !next.startsWith('-')
			if (joins) index += 1
			const given = joins ? next : value
			read.push(given === undefined ? `--${option.name}` : `--${option.name}=${given}`)
			continue
		}
		let answer = value
		if (answer === undefined && next !== undefined) {
			if (next === 'true' || next === 'false') {
				answer = next
				index += 1
			} else if (/^(no|yes)$/i.test(next) || (!takesWord && LOOSE_ANSWER.test(next))) {
				throw unclear(`${arg} ${next}`, option)
			}
		}
		// `--no-sync=false` could be meant either way.
		if (answer !== undefined && answer !== 'true' && (answer !== 'false' || saysNo))
			throw unclear(value === undefined ? `${arg} ${answer}` : arg, option)
		for (const [name, yes] of [
			...others.map((other) => [other.name, true] as const),
			[option.name, !saysNo && answer !== 'false'] as const,
		]) {
			const before = answers.get(name)
			if (before === yes) continue
			if (before !== undefined)
				throw new CliError(`--${name} is given as both yes and no. Write it once.`)
			answers.set(name, yes)
			read.push(yes ? `--${name}` : `--no-${name}`)
		}
	}
	return [...path, ...read]
}

/** Words that look like an answer, but may be an argument of a command that takes one (`off`). */
const LOOSE_ANSWER = /^(on|off|y|n|0|1|true|false)$/i

function unclear(typed: string, { name }: Option): CliError {
	return new CliError(
		`"${typed}" isn't clear. For yes, write --${name}. For no, write --no-${name}.`,
	)
}

interface Flag {
	option: Option
	value: string | undefined
	/** Written as `--no-name`. */
	saysNo: boolean
	/** The flags before this one in a group of short ones, such as `-yf`. */
	others: Option[]
}

/** Reads one argument as a flag of these options, or null when it isn't one they know. */
function parseFlag(arg: string, options: Options): Flag | null {
	const [, dashes, name = '', value] = /^(--?)([^-=][^=]*)(?:=(.*))?$/s.exec(arg) ?? []
	if (!dashes) return null
	if (dashes === '--') {
		const option = options.get(plain(name))
		if (option) return { option, value, saysNo: false, others: [] }
		const denied = /^no-?(.+)$/i.exec(name)?.[1]
		const no = denied ? options.get(plain(denied)) : undefined
		return no?.yesNo ? { option: no, value, saysNo: true, others: [] } : null
	}
	const letters = [...name].map((letter) => options.get(letter))
	const [first] = letters
	if (!first) return null
	const known = letters.filter((option) => option !== undefined)
	// `-wno` is a no to someone, and `-w -n -o` to citty.
	if (known.length < letters.length) {
		if (first.yesNo) throw unclear(arg, first)
		return null
	}
	const option = known.pop() ?? first
	return { option, value, saysNo: false, others: known }
}

interface FoundCommand {
	path: string[]
	command: CommandDef
	options: Options
	/** Everything that isn't the path, in the order it was typed. */
	rest: string[]
}

/** Follows the words of the command line to the command that runs. */
async function findCommand(main: CommandDef, argv: readonly string[]): Promise<FoundCommand> {
	const path: string[] = []
	const flags: string[] = []
	const options: Options = new Map()
	let command = main
	await addOptions(options, command)
	let index = 0
	while (index < argv.length) {
		const subCommands = await subCommandsOf(command)
		if (Object.keys(subCommands).length === 0) break
		const arg = argv[index] ?? ''
		if (arg.startsWith('-')) {
			index += 1
			// citty looks for the subcommand past a `--` too.
			if (arg === '--') continue
			flags.push(arg)
			const next = argv[index]
			if (next !== undefined && (await takesValue(arg, next, command, options))) {
				flags.push(next)
				index += 1
			}
			continue
		}
		const found: CommandDef | undefined = await resolved(subCommands[arg])
		if (!found) break
		command = found
		await addOptions(options, command)
		path.push(arg)
		index += 1
	}
	return { path, command, options, rest: [...flags, ...argv.slice(index)] }
}

/** Whether a flag before the subcommand's name owns the word after it. */
async function takesValue(
	arg: string,
	next: string,
	command: CommandDef,
	known: Options,
): Promise<boolean> {
	if (arg.includes('=') || next.startsWith('-')) return false
	// The flag may belong to a command further on, which isn't named yet.
	const matches = [known, ...(await optionsBelow(command))].flatMap((options) => {
		const flag = parseFlag(arg, options)
		return flag ? [flag.option] : []
	})
	if (matches.length === 0) return false
	if (next === 'true' || next === 'false') return true
	return matches.every((option) => !option.yesNo)
}

async function optionsBelow(command: CommandDef): Promise<Options[]> {
	const all: Options[] = []
	for (const entry of Object.values(await subCommandsOf(command))) {
		const sub = await resolved(entry)
		if (!sub) continue
		const options: Options = new Map()
		await addOptions(options, sub)
		all.push(options, ...(await optionsBelow(sub)))
	}
	return all
}

/** Adds a command's options. A subcommand's own come after its parent's, and win. */
async function addOptions(options: Options, command: CommandDef): Promise<void> {
	for (const [name, definition] of Object.entries(await argsOf(command))) {
		if (definition.type === 'positional') continue
		const option = { name, yesNo: definition.type === 'boolean' }
		const aliases = 'alias' in definition ? [definition.alias ?? []].flat() : []
		for (const written of [name, ...aliases]) options.set(plain(written), option)
	}
}

async function argsOf(command: CommandDef): Promise<ArgsDef> {
	return (await resolved(command.args)) ?? {}
}

async function subCommandsOf(command: CommandDef): Promise<SubCommandsDef> {
	return (await resolved(command.subCommands)) ?? {}
}

/** citty lets each part of a command be a value, a promise, or a function giving either. */
async function resolved<T>(
	value: T | Promise<T> | (() => T) | (() => Promise<T>) | undefined,
): Promise<T | undefined> {
	return typeof value === 'function' ? await (value as () => T | Promise<T>)() : await value
}

function plain(name: string): string {
	return name.replace(/-/g, '').toLowerCase()
}
