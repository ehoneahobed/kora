import { type ArgsDef, type CommandDef, defineCommand, runCommand } from 'citty'
import { expect, test } from 'vitest'
import { backupCommand } from '../commands/backup/backup-command'
import { cloudCommand } from '../commands/cloud/cloud-command'
import { createCommand } from '../commands/create/create-command'
import { deployCommand } from '../commands/deploy/deploy-command'
import { devCommand } from '../commands/dev/dev-command'
import { generateCommand } from '../commands/generate/generate-command'
import { importCommand } from '../commands/import/import-command'
import { loginCommand } from '../commands/login/login-command'
import { logsCommand } from '../commands/logs/logs-command'
import { migrateCommand } from '../commands/migrate/migrate-command'
import { statusCommand } from '../commands/status/status-command'
import { upgradeCommand } from '../commands/upgrade/upgrade-command'
import { readArgs } from './argv'

const commands = {
	backup: backupCommand,
	cloud: cloudCommand,
	create: createCommand,
	deploy: deployCommand,
	dev: devCommand,
	generate: generateCommand,
	import: importCommand,
	login: loginCommand,
	logs: logsCommand,
	migrate: migrateCommand,
	status: statusCommand,
	upgrade: upgradeCommand,
} as unknown as Record<string, CommandDef>
const main = defineCommand({ subCommands: commands })

/** What the command that would run is given, read by citty itself from the real definitions. */
async function read(line: string): Promise<Record<string, unknown>> {
	const seen: Array<Record<string, unknown>> = []
	const recorded = (command: CommandDef, path: string): CommandDef => ({
		args: command.args as ArgsDef,
		subCommands: Object.fromEntries(
			Object.entries((command.subCommands ?? {}) as Record<string, CommandDef>).map(
				([name, sub]) => [name, recorded(sub, `${path} ${name}`.trim())],
			),
		),
		run: ({ args }) => {
			seen.push({ ...args, command: path })
		},
	})
	await runCommand(recorded(main as CommandDef, ''), {
		rawArgs: await readArgs(main, line === '' ? [] : line.split(' ')),
	})
	return seen[0] ?? {}
}

test.each<[string, Record<string, unknown>]>([
	// Before the command, or between its words: the flag still reaches the command that runs.
	['--dry-run migrate', { command: 'migrate', 'dry-run': true }],
	['--dry-run --apply migrate', { command: 'migrate', 'dry-run': true, apply: true }],
	['--dry-run upgrade', { command: 'upgrade', 'dry-run': true }],
	[
		'--merge backup restore --file b.kora',
		{ command: 'backup restore', merge: true, file: 'b.kora' },
	],
	[
		'backup --merge restore --file b.kora',
		{ command: 'backup restore', merge: true, file: 'b.kora' },
	],
	['--url http://h status', { command: 'status', url: 'http://h' }],
	['--platform=kora-cloud import f.kora', { command: 'import', platform: 'kora-cloud' }],
	['-y create app', { command: 'create', name: 'app', yes: true }],
	['--output o.ts generate types', { command: 'generate types', output: 'o.ts' }],
	['deploy --json status', { command: 'deploy status', json: true }],
	[
		'--confirm deploy --platform kora-cloud rollback dpl_1',
		{ command: 'deploy rollback', platform: 'kora-cloud', id: 'dpl_1' },
	],
	[
		'cloud repo --confirm auto-deploy off',
		{ command: 'cloud repo auto-deploy', confirm: true, state: 'off' },
	],
	['cloud repo --confirm false disconnect', { command: 'cloud repo disconnect', confirm: false }],
	['deploy --confirm rollback dpl_1', { command: 'deploy rollback', id: 'dpl_1' }],
	['deploy rollback --confirm dpl_1', { command: 'deploy rollback', id: 'dpl_1' }],
	['deploy --confirm rollback no', { command: 'deploy rollback', id: 'no' }],
	['--verbose import f.kora', { command: 'import', file: 'f.kora' }],
	// A value stays with its flag.
	['create --template= app', { command: 'create', name: 'app', template: '' }],
	['create off --yes', { command: 'create', name: 'off', yes: true }],
	['-force migrate --apply', { command: 'migrate', apply: true }],
	['deploy --app= --prod', { command: 'deploy', app: '', prod: true }],
	// After a -- only words follow, unless a subcommand does.
	['deploy -- --prod', { command: 'deploy', prod: false }],
	['-- --verbose migrate --apply', { command: 'migrate', apply: true }],
	[
		'deploy --platform fly --prod --app a',
		{ command: 'deploy', platform: 'fly', prod: true, app: 'a' },
	],
	['deploy --app no --region yes', { command: 'deploy', app: 'no', region: 'yes' }],
	['create app --template react-sync', { command: 'create', name: 'app', template: 'react-sync' }],
	['cloud repo auto-deploy --confirm off', { confirm: true, state: 'off' }],
	['deploy rollback no', { command: 'deploy rollback', id: 'no' }],
	['create -- no', { command: 'create', name: 'no' }],
	// Every clear no.
	['deploy --prod false', { prod: false }],
	['deploy --no-prod', { prod: false }],
	['dev --no-sync --no-watch', { sync: false, watch: false }],
	['dev --no-sync=true --no-watch true', { sync: false, watch: false }],
	['dev --sync=false --sync=false', { sync: false, watch: true }],
	['login --no-browser=true', { browser: false }],
	['logs --no-follow', { follow: false }],
	// Either spelling of a flag.
	['upgrade --dryRun', { 'dry-run': true }],
	['dev --noSync', { sync: false }],
	['create app -y --skipInstall', { yes: true, 'skip-install': true }],
])('kora %s', async (line, expected) => {
	expect(await read(line)).toMatchObject(expected)
})

test.each([
	'deploy --prod=no',
	'deploy --prod=',
	'deploy --prod=False',
	'deploy --prod no',
	'deploy --prod --no-prod',
	'deploy --prod --no-prod=true',
	'--prod=no deploy',
	'-- upgrade --yes=no',
	'-- migrate --apply=no',
	'backup -- restore --file x --merge=no',
	'backup restore --file x --merge off',
	'migrate --apply 0',
	'migrate --apply n',
	'migrate --apply off',
	'migrate --apply False',
	'upgrade --yes FALSE',
	'dev --no-sync=false',
	'dev --no-sync false',
	'status -wno',
	'create -yno x',
	'create -y=no x',
	'create -y --yes=false x',
	'cloud repo disconnect --confirm=no',
	'cloud repo disconnect --confirm off',
	'-- --verbose upgrade --yes=no',
	'create x --tailwind off',
	'create --sync 0 x',
	'create --tailwind off',
	'create --yes n',
	'migrate --apply nope',
	// An empty variable in a script: kora deploy --prod "$PROD"
	'deploy --prod ',
	'migrate --apply ',
	'backup restore --file x --merge ',
	'upgrade --yes ',
	'cloud repo disconnect --confirm ',
])('kora %s is refused', async (line) => {
	await expect(read(line)).rejects.toThrow(/isn't clear|both/)
})

test.each([
	[
		'deploy rollback dpl_1 --platform=fly',
		{ command: 'deploy rollback', id: 'dpl_1', platform: 'fly' },
	],
	[
		'cloud repo auto-deploy off --confirm',
		{ command: 'cloud repo auto-deploy', state: 'off', confirm: true },
	],
	[
		'import f.kora --platform=kora-cloud',
		{ command: 'import', file: 'f.kora', platform: 'kora-cloud' },
	],
	['create app --template=react-sync -y', { command: 'create', name: 'app', yes: true }],
	[
		'backup restore --file=b.kora --merge',
		{ command: 'backup restore', file: 'b.kora', merge: true },
	],
])(
	'a flag the command has no use for changes nothing or stops it, wherever it stands: kora %s',
	async (line, expected) => {
		const typed = line.split(' ')
		for (const stray of ['--verbose', '-x', '--prod', '--confirm'])
			for (let at = 0; at <= typed.length; at += 1)
				await read(typed.toSpliced(at, 0, stray).join(' ')).then(
					(result) => expect(result).toMatchObject(expected),
					(error: Error) => {
						// Only where the next word could be the flag's own.
						expect(error.message).toBe(
							`Unknown option ${stray}. Leave it out, or see what there is with --help.`,
						)
						expect(typed[at]).not.toMatch(/^-/)
					},
				)
	},
)

test.each([
	'deploy rollback --tail 5 dpl_1',
	'deploy rollback --tail 5',
	'--tail 5 deploy rollback',
	'create --foo v',
	'import --foo v',
	'deploy rollback dpl_1 --tail 5',
	'import --foo v f.kora',
	'create --foo v my-app',
	'create --confirm true my-app',
	'migrate --foo v',
])(
	'kora %s is refused: the word may be the value of an option the command does not have',
	async (line) => {
		await expect(read(line)).rejects.toThrow(/Unknown option --(tail|foo|confirm)/)
	},
)

test('an option that takes the command for its value leaves no command to run', async () => {
	for (const line of ['--app deploy --prod=no', '--app deploy --prod'])
		expect((await read(line)).command).toBe('')
	expect((await read('backup --url restore --merge')).command).toBe('backup')
})

test('the refusal says how to write each answer, with the name the command knows', async () => {
	await expect(read('logs -f=no')).rejects.toThrow(
		'"-f=no" isn\'t clear. For yes, write --follow. For no, write --no-follow.',
	)
	await expect(read('upgrade --dryRun=no')).rejects.toThrow('For yes, write --dry-run.')
})

test('what citty reports itself is left to it', async () => {
	expect(await readArgs(main, [])).toEqual([])
	expect(await readArgs(main, ['--version'])).toEqual(['--version'])
	expect(await readArgs(main, ['nowhere', '--x'])).toEqual(['nowhere', '--x'])
	expect(await readArgs(main, ['deploy', '--platform', 'fly', '--help'])).toEqual([
		'deploy',
		'--platform=fly',
		'--help',
	])
	expect(await readArgs(main, ['deploy', '--app'])).toEqual(['deploy', '--app'])
})
