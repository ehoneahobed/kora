import { defineCommand } from 'citty'
import { type CloudProjectOverview, KoraCloudClient } from '../../cloud/cloud-client'
import { DEFAULT_KORA_CLOUD_API_URL, readCredentials } from '../../cloud/credentials'
import { readProjectLink } from '../../cloud/project-link'
import {
	CliError,
	InvalidProjectError,
	KoraCloudError,
	KoraCloudSignInRequiredError,
} from '../../errors'
import { createPromptClient } from '../../prompts/prompt-client'
import { findProjectRoot } from '../../utils/fs-helpers'
import { type Logger, createLogger } from '../../utils/logger'
import { openBrowser } from '../../utils/open-browser'

export interface RepoCommandOptions {
	projectRoot?: string | undefined
	client?: KoraCloudClient | undefined
	logger?: Logger | undefined
	/** Whether someone can be asked. Found from the terminal when left out. */
	interactive?: boolean | undefined
	/** `--confirm`: the change was agreed to on the command line. */
	confirmed?: boolean | undefined
	confirm?: ((message: string) => Promise<boolean>) | undefined
	browser?: boolean | undefined
	openBrowser?: ((url: string) => void) | undefined
}

interface RepoContext {
	client: KoraCloudClient
	logger: Logger
	projectId: string
	overview: CloudProjectOverview
}

/**
 * Opens the console page that connects this project to a GitHub repository, or to another one.
 * GitHub needs the person's own approval, so it can't be finished in the terminal.
 */
export async function runRepoConnect(options: RepoCommandOptions = {}): Promise<void> {
	const { client, logger, projectId, overview } = await repoContext(options)
	const console = consoleUrl(client, overview)
	if (!console)
		throw new KoraCloudError(
			"This Kora Cloud doesn't say where its console is. Open this project's Settings there and choose Connect a repository.",
			'console_unknown',
			null,
		)
	const address = `${console}/connect/github?project=${encodeURIComponent(projectId)}`
	if (overview.repository)
		logger.info(
			`Connected now: ${overview.repository.repository}. The page below can choose another repository, folder or branch.`,
		)
	logger.info(`Connect a repository at ${address}`)
	if (options.browser !== false) (options.openBrowser ?? openBrowser)(address)
}

/** Disconnects the project's repository. What runs, and everything the project owns, stays. */
export async function runRepoDisconnect(options: RepoCommandOptions = {}): Promise<void> {
	const { client, logger, projectId, overview } = await repoContext(options)
	if (overview.repository === null) {
		logger.info('No repository is connected to this project.')
		return
	}
	const name = overview.repository?.repository ?? 'the repository'
	logger.info(
		'The running version, your data, settings, secrets, domains and backups stay as they are, and `kora deploy` keeps working.',
	)
	logger.info(
		'A push that is waiting, building or deploying is stopped, unless it has already started going live. Open previews stay until they have gone a week without a push.',
	)
	if (!(await agreed(options, logger, `Disconnect ${name} from ${projectName(overview)}?`))) return
	await supported(client.disconnectRepository(projectId))
	logger.success(`Disconnected ${name}. Pushes no longer deploy.`)
	logger.step('Kora Cloud stays installed on GitHub, where your other projects may use it.')
}

/** Turns deploying on every push to the production branch on or off. */
export async function runRepoAutoDeploy(
	value: string,
	options: RepoCommandOptions = {},
): Promise<void> {
	if (value !== 'on' && value !== 'off')
		throw new CliError(
			`Say on or off: kora cloud repo auto-deploy on|off${value ? ` (got "${value}")` : ''}.`,
		)
	const enabled = value === 'on'
	const { client, logger, projectId, overview } = await repoContext(options)
	const { repository } = overview
	if (repository === null)
		throw new KoraCloudError(
			'No repository is connected to this project. `kora cloud repo connect` connects one.',
			'repository_connection_not_found',
			404,
		)
	if (repository?.automaticProductionDeployments === enabled) {
		logger.info(`Deploying on push is already ${value}.`)
		return
	}
	const branch = repository
		? `${repository.productionBranch} on ${repository.repository}`
		: 'the production branch'
	const question = enabled
		? `Deploy ${projectName(overview)} to production on every push to ${branch}?`
		: `Stop deploying ${projectName(overview)} when someone pushes to ${branch}?`
	if (!(await agreed(options, logger, question))) return
	await supported(client.setDeployOnPush(projectId, enabled))
	logger.success(
		enabled
			? 'Deploying on push is on, from the next push. Nothing is built until then.'
			: 'Deploying on push is off, from the next push. A push that already arrived still finishes.',
	)
}

async function repoContext(options: RepoCommandOptions): Promise<RepoContext> {
	const projectRoot = options.projectRoot ?? (await findProjectRoot())
	if (!projectRoot) throw new InvalidProjectError(process.cwd())
	const link = await readProjectLink(projectRoot)
	if (!link)
		throw new KoraCloudError(
			'This project is not linked to Kora Cloud yet. Run `kora deploy --platform kora-cloud` first.',
			'not_linked',
			null,
		)
	const client = options.client ?? (await signedInClient())
	return {
		client,
		logger: options.logger ?? createLogger(),
		projectId: link.projectId,
		overview: await client.projectOverview(link.projectId),
	}
}

async function signedInClient(): Promise<KoraCloudClient> {
	const credentials = await readCredentials()
	if (!credentials) throw new KoraCloudSignInRequiredError()
	return new KoraCloudClient(credentials.apiUrl, credentials.token)
}

/** The console's address: what Kora Cloud says, or the hosted one's own when it is too old to say. */
function consoleUrl(client: KoraCloudClient, overview: CloudProjectOverview): string | null {
	const said =
		overview.consoleUrl ??
		(client.apiUrl === DEFAULT_KORA_CLOUD_API_URL ? 'https://console.koracloud.app' : null)
	if (!said || !URL.canParse(said)) return null
	const { protocol, origin, pathname } = new URL(said)
	// It is handed to the system to open, so only a web page will do.
	return protocol === 'https:' || protocol === 'http:'
		? `${origin}${pathname.replace(/\/+$/, '')}`
		: null
}

function projectName(overview: CloudProjectOverview): string {
	return overview.project?.name ?? 'this project'
}

async function agreed(
	options: RepoCommandOptions,
	logger: Logger,
	question: string,
): Promise<boolean> {
	if (options.confirmed) return true
	const interactive =
		options.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)
	if (!interactive)
		throw new CliError('Nobody can be asked here. Pass --confirm to go ahead without a question.')
	const confirm =
		options.confirm ?? ((message: string) => createPromptClient().confirm(message, false))
	if (await confirm(question)) return true
	logger.warn('Nothing was changed.')
	return false
}

async function supported(change: Promise<void>): Promise<void> {
	try {
		await change
	} catch (error) {
		if (error instanceof KoraCloudError && error.cloudCode === 'route_not_found')
			throw new KoraCloudError(
				"This Kora Cloud doesn't support this from the CLI yet. Use the project's Settings in the console.",
				'not_supported',
				error.status,
			)
		throw error
	}
}

/**
 * Whether --confirm was given, and nothing beside it says otherwise. citty takes `--confirm=no` as a
 * yes and `--confirm no` as a yes with a stray word, so both are refused. `words` is how many words
 * the command itself takes.
 */
export function confirmed(
	rawArgs: readonly string[],
	args: { confirm?: unknown; _: readonly string[] },
	words: number,
): boolean {
	const odd = rawArgs.find((arg) => /^--confirm=(?!(true|false)$)/.test(arg))
	if (odd) throw new CliError(`${odd} isn't clear. Pass --confirm to go ahead, or leave it out.`)
	const extra = args._[words]
	if (extra !== undefined)
		throw new CliError(`"${extra}" isn't expected here, so nothing was changed.`)
	if (rawArgs.includes('--confirm=false') || rawArgs.includes('--no-confirm')) return false
	return args.confirm === true
}

const confirmArg = {
	confirm: {
		type: 'boolean',
		description: 'Go ahead without asking (needed when there is no terminal, as in CI)',
		default: false,
	},
} as const

const repoCommand = defineCommand({
	meta: { name: 'repo', description: 'The GitHub repository this project deploys from' },
	subCommands: {
		connect: defineCommand({
			meta: {
				name: 'connect',
				description: 'Open the console page that connects a repository, or changes it',
			},
			args: {
				browser: {
					type: 'boolean',
					description: 'Open the page in a browser (--no-browser only prints it)',
					default: true,
				},
			},
			async run({ args }) {
				await runRepoConnect({ browser: args.browser !== false })
			},
		}),
		disconnect: defineCommand({
			meta: { name: 'disconnect', description: 'Stop deploying from the connected repository' },
			args: confirmArg,
			async run({ args, rawArgs }) {
				await runRepoDisconnect({ confirmed: confirmed(rawArgs, args, 0) })
			},
		}),
		'auto-deploy': defineCommand({
			meta: {
				name: 'auto-deploy',
				description: 'Turn deploying on every push to the production branch on or off',
			},
			args: {
				state: { type: 'positional', description: 'on or off', required: false },
				...confirmArg,
			},
			async run({ args, rawArgs }) {
				await runRepoAutoDeploy(String(args.state ?? ''), {
					confirmed: confirmed(rawArgs, args, 1),
				})
			},
		}),
	},
})

export const cloudCommand = defineCommand({
	meta: { name: 'cloud', description: 'Manage this project on Kora Cloud' },
	subCommands: { repo: repoCommand },
})
