import { KoraError } from '@korajs/core'
import { defineCommand } from 'citty'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { runCli } from './run-cli'

class Exited extends Error {}

describe('runCli prints a failure once', () => {
	let output: string[]
	beforeEach(() => {
		output = []
		const capture = (...parts: unknown[]) => {
			output.push(parts.map(String).join(' '))
		}
		vi.spyOn(console, 'log').mockImplementation(capture)
		vi.spyOn(console, 'error').mockImplementation(capture)
		vi.spyOn(console, 'warn').mockImplementation(capture)
		vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Exited()
		}) as never)
	})
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	const failing = (error: Error) =>
		defineCommand({
			meta: { name: 'kora' },
			subCommands: {
				go: defineCommand({ meta: { name: 'go' }, run: () => Promise.reject(error) }),
			},
		})

	test('a plain error: its message once, no stack, and how to see it', async () => {
		await expect(
			runCli(failing(new Error('Missing app name in --confirm mode.')), ['go']),
		).rejects.toBeInstanceOf(Exited)
		const text = output.join('\n')
		expect(text.match(/Missing app name in --confirm mode\./g)).toHaveLength(1)
		expect(text).not.toMatch(/\n\s+at /)
		expect(text).toMatch(/KORA_DEBUG=1/)
	})

	test('a failure leaves standard output empty, so --json output stays readable by a program', async () => {
		const printed: unknown[] = []
		vi.spyOn(console, 'log').mockImplementation((...parts) => {
			printed.push(...parts)
		})
		await expect(runCli(failing(new Error('boom')), ['go'])).rejects.toBeInstanceOf(Exited)
		expect(printed).toEqual([])
	})

	test('with KORA_DEBUG the stack is shown too, still with the message once', async () => {
		vi.stubEnv('KORA_DEBUG', '1')
		await expect(runCli(failing(new Error('boom')), ['go'])).rejects.toBeInstanceOf(Exited)
		const text = output.join('\n')
		expect(text).toMatch(/at /)
		expect(text.match(/boom/g)?.length).toBeLessThanOrEqual(2)
	})

	test('a KoraError: only its message', async () => {
		await expect(
			runCli(failing(new KoraError('Not signed in.', 'X')), ['go']),
		).rejects.toBeInstanceOf(Exited)
		const text = output.join('\n')
		expect(text.match(/Not signed in\./g)).toHaveLength(1)
		expect(text).not.toMatch(/KORA_DEBUG/)
	})
})

describe('a yes/no flag is only ever a clear yes or no', () => {
	const ran: Array<Record<string, unknown>> = []
	const main = defineCommand({
		meta: { name: 'kora' },
		subCommands: {
			go: defineCommand({
				args: {
					prod: { type: 'boolean', alias: 'p', default: false },
					'dry-run': { type: 'boolean', default: false },
					platform: { type: 'string' },
					state: { type: 'positional', valueHint: 'on|off', required: false },
				},
				run: ({ args }) => {
					ran.push({ prod: args.prod, dry: args['dry-run'], platform: args.platform })
				},
			}),
		},
	})
	beforeEach(() => {
		ran.length = 0
		vi.spyOn(console, 'error').mockImplementation(() => undefined)
		vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Exited()
		}) as never)
	})
	afterEach(() => {
		vi.restoreAllMocks()
	})

	test.each([
		[['go', '--prod=no']],
		[['go', '--prod=']],
		[['go', '--prod=False']],
		[['go', '--prod=0']],
		[['go', '--prod=yes']],
		[['go', '--prod', 'no']],
		[['go', '--prod', 'NO']],
		[['go', '-p=no']],
		[['go', '-p', 'no']],
		[['go', '--dryRun=no']],
		[['--', 'go', '--prod=no']],
		[['go', '--dry-run=no']],
		[['go', '--no-prod=false']],
		[['--prod=no', 'go']],
	])('%j stops before anything runs', async (argv) => {
		await expect(runCli(main, argv)).rejects.toBeInstanceOf(Exited)
		expect(ran).toEqual([])
	})

	test('help is shown whatever else is on the line', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => undefined)
		vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
		await expect(runCli(main, ['go', '--prod=no', '--help'])).resolves.toBeUndefined()
		expect(ran).toEqual([])
	})

	test.each([
		[['go', '--prod'], true],
		[['go', '--prod=true'], true],
		[['go', '--prod', 'off'], true],
		[['go', '--prod=false'], false],
		[['go', '--prod', 'false'], false],
		[['go', '--no-prod'], false],
		[['go', '--no-prod=true'], false],
		[['go', '--platform=no'], false],
		[['go', '--platform', 'no'], false],
		[['go', '--', '--prod=no'], false],
	])('%j runs with prod %s', async (argv, prod) => {
		await runCli(main, argv)
		expect(ran.map((args) => args.prod)).toEqual([prod])
	})
})
