import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { defineCommand } from 'citty'
import { type CloudDeploymentDetails, describeDetails } from '../../cloud/deployment-details'
import { readProjectLink } from '../../cloud/project-link'
import { CliError, DeployPlatformUnavailableError, InvalidProjectError } from '../../errors'
import { createPromptClient } from '../../prompts/prompt-client'
import { findProjectRoot } from '../../utils/fs-helpers'
import { createLogger } from '../../utils/logger'
import type { DeployResult } from './adapters/adapter'
import {
	type ContextAwareDeployAdapter,
	DEPLOY_PLATFORMS,
	type DeployAdapter,
	type DeployPlatform,
	type DeploymentStatus,
	IMPLEMENTED_DEPLOY_PLATFORMS,
	type ProjectConfig,
	isDeployPlatform,
	isImplementedDeployPlatform,
} from './adapters/adapter'
import { createDeployAdapter } from './adapters/factory'
import { syncUrlFor } from './adapters/kora-cloud-adapter'
import {
	writeDockerIgnoreArtifact,
	writeDockerfileArtifact,
} from './artifacts/dockerfile-generator'
import {
	type DeployState,
	readDeployState,
	resetDeployState,
	resolveDeployDirectory,
	updateDeployState,
	writeDeployState,
} from './state/deploy-state'

const platformArg = {
	type: 'string',
	description: 'Which platform to ask, when this folder deploys to more than one',
} as const

/**
 * The `deploy` command for Phase 13.
 *
 * This command orchestrates:
 * - deploy state resolution and persistence
 * - artifact generation
 * - adapter-driven provision/build/deploy flows
 */
export const deployCommand = defineCommand({
	meta: {
		name: 'deploy',
		description: 'Deploy a Kora project to your selected platform',
	},
	args: {
		platform: {
			type: 'string',
			description: `Deployment platform (${DEPLOY_PLATFORMS.join(', ')})`,
		},
		app: {
			type: 'string',
			description: 'Application name used by the target platform',
		},
		region: {
			type: 'string',
			description: 'Preferred deployment region (for example: iad, lhr, syd)',
		},
		prod: {
			type: 'boolean',
			description: 'Deploy to production environment',
			default: false,
		},
		confirm: {
			type: 'boolean',
			description: 'Non-interactive mode (fail fast on missing required data)',
			default: false,
		},
		reset: {
			type: 'boolean',
			description: 'Delete .kora/deploy state and generated artifacts',
			default: false,
		},
	},
	subCommands: {
		status: defineCommand({
			meta: {
				name: 'status',
				description: 'Show current deployment status',
			},
			args: {
				platform: platformArg,
				json: {
					type: 'boolean',
					description: 'Print one JSON object and nothing else',
					default: false,
				},
			},
			async run({ args }) {
				const report = await readStatusReport(await requireProjectRoot(), args.platform)
				if (args.json === true) {
					process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
					return
				}
				const logger = createLogger()
				if (!report.platform) {
					logger.warn(report.message)
					if (report.alsoLinkedTo) logger.info(LINKED_TOO)
					return
				}
				logger.banner()
				logger.info(`Platform: ${report.platform}`)
				logger.step(`App: ${report.app ?? 'n/a'}`)
				if (report.platform !== 'kora-cloud') logger.step(`Region: ${report.region ?? 'n/a'}`)
				logger.step(`Last deployment from here: ${report.lastDeploymentId ?? 'n/a'}`)
				logger.step(`Status: ${report.state}`)
				logger.step(`Message: ${report.message}`)
				logger.step(`Live URL: ${report.liveUrl ?? 'n/a'}`)
				logger.step(`Sync URL: ${report.syncUrl ?? 'n/a'}`)
				if (report.cloud) for (const line of describeDetails(report.cloud)) logger.step(line)
				if (report.alsoLinkedTo) logger.info(LINKED_TOO)
			},
		}),
		rollback: defineCommand({
			meta: {
				name: 'rollback',
				description: 'Rollback the current deployment',
			},
			args: {
				platform: platformArg,
				id: {
					type: 'positional',
					description: 'Optional deployment identifier',
					required: false,
				},
			},
			async run({ args }) {
				const logger = createLogger()
				const projectRoot = await requireProjectRoot()
				const target = await findDeployment(projectRoot, args.platform)
				if (!target.platform) {
					logger.warn(target.message)
					return
				}
				const { adapter, platform, state } = target
				const deploymentId =
					typeof args.id === 'string' && args.id.length > 0
						? args.id
						: (state?.lastDeploymentId ?? 'latest')
				await adapter.rollback(deploymentId)
				logger.success(`Rolled back ${platform} deployment to ${deploymentId}.`)
			},
		}),
		restart: defineCommand({
			meta: {
				name: 'restart',
				description: 'Restart the running version (same release and data)',
			},
			args: { platform: platformArg },
			async run({ args }) {
				const logger = createLogger()
				const projectRoot = await requireProjectRoot()
				const target = await findDeployment(projectRoot, args.platform)
				if (!target.platform) {
					logger.warn(target.message)
					return
				}
				const { adapter, platform } = target
				if (!adapter.restart) {
					logger.warn(
						`Restarting isn't available for ${platform} from the CLI. Use its own dashboard.`,
					)
					return
				}
				await adapter.restart()
				logger.success(
					`Restarting: the running version starts again with the same release and data. \`kora deploy status${args.platform ? ` --platform ${platform}` : ''}\` shows how it is running.`,
				)
			},
		}),
		logs: defineCommand({
			meta: {
				name: 'logs',
				description: 'Read deployment logs',
			},
			args: { platform: platformArg },
			async run({ args }) {
				const logger = createLogger()
				const projectRoot = await requireProjectRoot()
				const target = await findDeployment(projectRoot, args.platform)
				if (!target.platform) {
					logger.warn(target.message)
					return
				}
				const { adapter, platform } = target
				const logLines = adapter.logs({ tail: 200 })
				let hasLines = false
				for await (const line of logLines) {
					hasLines = true
					logger.step(`[${line.level}] ${line.message}`)
				}
				if (!hasLines) {
					logger.warn(`No logs returned from ${platform}.`)
				}
			},
		}),
	},
	async run({ args, rawArgs }) {
		// Citty calls run() even after subcommand execution.
		// Guard against double-execution when a subcommand was invoked.
		const subCommandNames = ['status', 'rollback', 'restart', 'logs']
		if (rawArgs.some((arg) => subCommandNames.includes(arg))) {
			return
		}

		const logger = createLogger()
		const prompts = createPromptClient()
		const projectRoot = await requireProjectRoot()

		if (args.reset === true) {
			await resetDeployState(projectRoot)
			logger.success('Reset .kora/deploy state.')
			return
		}

		const existingState = await readDeployState(projectRoot)
		const confirmMode = args.confirm === true
		const platform = await resolvePlatform({
			promptClient: prompts,
			platformArg: args.platform,
			storedPlatform: existingState?.platform,
			confirm: confirmMode,
		})
		// Refuse a coming-soon platform up front, before any artifact or state is written (DX-8).
		if (!isImplementedDeployPlatform(platform)) {
			throw new DeployPlatformUnavailableError(platform, IMPLEMENTED_DEPLOY_PLATFORMS)
		}
		// Kora Cloud chooses where to run, and deploys to production from the CLI: previews come
		// from pull requests, so there is no CLI preview to fall back to.
		const cloud = platform === 'kora-cloud'
		// A folder linked to a Kora Cloud project (.kora/cloud.json) already says where it deploys:
		// the app name is only a label then, so --confirm (CI) needs no --app.
		const linked = cloud && (await readProjectLink(projectRoot)) !== null
		const appName = resolveAppName(
			args.app,
			existingState?.appName,
			projectRoot,
			confirmMode && !linked,
		)
		const region = cloud ? null : resolveRegion(args.region, existingState?.region, confirmMode)
		if (cloud && args.prod !== true) {
			if (confirmMode || !isInteractiveTerminal()) {
				throw new CliError(
					'Kora Cloud deploys to production from the CLI (previews come from pull requests). Pass --prod to confirm.',
				)
			}
			const proceed = await prompts.confirm(
				'Kora Cloud deploys to production from the CLI; previews come from pull requests. Deploy to production?',
				true,
			)
			if (!proceed) {
				logger.warn('Nothing was deployed.')
				return
			}
		}
		const deployDirectory = resolveDeployDirectory(projectRoot)
		const environment = args.prod === true || cloud ? 'production' : 'preview'
		const deployTarget = detectDeployTarget(projectRoot)
		const config: ProjectConfig = {
			projectRoot,
			appName,
			region,
			environment,
			confirm: confirmMode,
			deployTarget,
		}
		const adapter = createDeployAdapter(platform)
		configureAdapterContext(adapter, {
			projectRoot,
			appName,
			region,
		})

		logger.banner()
		logger.info(
			`Deploying to ${platform} (${appName}${region ? `, ${region}` : ''}, ${environment})`,
		)
		if (deployTarget === 'sync-server') {
			logger.step('Detected Tauri project. Deploying the sync server only.')
		}
		if (confirmMode) {
			logger.step('Running in --confirm mode (non-interactive, fail-fast).')
		}

		if (!cloud)
			await writeDockerfileArtifact(deployDirectory, {
				clientDirectory: deployTarget === 'sync-server' ? null : undefined,
				// The bundled server keeps these external; match @korajs/server's own ranges.
				nativeDependencies: {
					'better-sqlite3': '^12.8.0',
					'drizzle-orm': '^0.45.2',
					postgres: '^4.3.0',
				},
			})
		if (!cloud) await writeDockerIgnoreArtifact(deployDirectory)
		const detected = await adapter.detect()
		if (!detected) {
			await adapter.install()
		}
		await adapter.authenticate()
		const provisionResult = await adapter.provision(config)
		const artifacts = await adapter.build(config)
		const deployResult = await adapter.deploy(artifacts)

		if (existingState) {
			await updateDeployState(projectRoot, {
				platform,
				appName,
				region,
				projectRoot,
				liveUrl: deployResult.liveUrl,
				syncUrl: deployResult.syncUrl,
				databaseId: provisionResult.databaseId,
				lastDeploymentId: deployResult.deploymentId,
			})
		} else {
			await writeDeployState(projectRoot, {
				platform,
				appName,
				region,
				projectRoot,
				liveUrl: deployResult.liveUrl,
				syncUrl: deployResult.syncUrl,
				databaseId: provisionResult.databaseId,
				lastDeploymentId: deployResult.deploymentId,
			})
		}

		reportDeployResult(logger, deployResult)
	},
})

const LINKED_TOO =
	'This folder is linked to a Kora Cloud project too: kora deploy status --platform kora-cloud'
const NOT_DEPLOYED = 'No deployment state found. Run `kora deploy` first.'

interface DeploymentTarget {
	platform: DeployPlatform
	/** What the last deploy from this folder saved, when it was to this platform. */
	state: DeployState | null
	/** Whether the folder is linked to a Kora Cloud project. */
	linked: boolean
	adapter: DeployAdapter
}

interface NoDeploymentTarget {
	platform: null
	/** Why there is nothing to ask about. */
	message: string
	linked: boolean
}

/**
 * The deployment to ask about: on the platform asked for, else where this folder last deployed,
 * else the Kora Cloud project it is linked to, even if nothing was ever deployed from here.
 */
async function findDeployment(
	projectRoot: string,
	asked?: unknown,
): Promise<DeploymentTarget | NoDeploymentTarget> {
	const saved = await readDeployState(projectRoot)
	const linked = (await readProjectLink(projectRoot)) !== null
	if (asked !== undefined && !(typeof asked === 'string' && isDeployPlatform(asked)))
		throw new CliError(
			`Unknown platform "${String(asked)}". Choose one of: ${DEPLOY_PLATFORMS.join(', ')}.`,
		)
	const platform = asked ?? saved?.platform ?? (linked ? 'kora-cloud' : null)
	if (!platform) return { platform: null, message: NOT_DEPLOYED, linked }
	const state = saved?.platform === platform ? saved : null
	if (!state && !(platform === 'kora-cloud' && linked))
		return {
			platform: null,
			message: `Nothing was deployed to ${platform} from this folder.`,
			linked,
		}
	const adapter = createDeployAdapter(platform)
	configureAdapterContext(adapter, {
		projectRoot,
		appName: state?.appName ?? basename(projectRoot),
		region: state?.region ?? null,
	})
	return { platform, state, linked, adapter }
}

/** What `kora deploy status --json` prints. Fields are only ever added; see docs/api/cli.md. */
interface StatusReport {
	schemaVersion: 1
	/** Null when this project was never deployed from here and isn't linked to Kora Cloud. */
	platform: DeployPlatform | null
	app: string | null
	region: string | null
	state: DeploymentStatus['state']
	message: string
	liveUrl: string | null
	syncUrl: string | null
	/** The last deployment made from this folder, which need not be the newest one. */
	lastDeploymentId: string | null
	/** Set when this reports another platform while the folder is linked to a Kora Cloud project. */
	alsoLinkedTo: 'kora-cloud' | null
	cloud: CloudDeploymentDetails | null
}

async function readStatusReport(projectRoot: string, asked?: unknown): Promise<StatusReport> {
	const target = await findDeployment(projectRoot, asked)
	if (!target.platform)
		return {
			schemaVersion: 1,
			platform: null,
			app: null,
			region: null,
			state: 'unknown',
			message: target.message,
			liveUrl: null,
			syncUrl: null,
			lastDeploymentId: null,
			alsoLinkedTo: target.linked ? 'kora-cloud' : null,
			cloud: null,
		}
	const { platform, state, linked, adapter } = target
	const alsoLinkedTo = linked && platform !== 'kora-cloud' ? 'kora-cloud' : null
	const { status, cloud } = await (adapter.statusReport
		? adapter.statusReport()
		: adapter.status().then((found) => ({ status: found, cloud: null }))
	).catch((error: unknown) => {
		// The project it is linked to may be the one that matters now, so an error doesn't hide it.
		if (alsoLinkedTo) createLogger().warn(LINKED_TOO)
		throw error
	})
	// What Kora Cloud answers is current. The addresses saved at the last deploy may not be.
	const liveUrl = status.liveUrl ?? (cloud ? null : (state?.liveUrl ?? null))
	return {
		schemaVersion: 1,
		platform,
		app: state?.appName ?? cloud?.project?.slug ?? null,
		region: state?.region ?? null,
		state: status.state,
		message: status.message,
		liveUrl,
		syncUrl: cloud ? (liveUrl ? syncUrlFor(liveUrl) : null) : (state?.syncUrl ?? null),
		lastDeploymentId: state?.lastDeploymentId ?? null,
		alsoLinkedTo,
		cloud,
	}
}

interface ResolvePlatformOptions {
	promptClient: ReturnType<typeof createPromptClient>
	platformArg: unknown
	storedPlatform: DeployPlatform | undefined
	confirm: boolean
}

async function resolvePlatform(options: ResolvePlatformOptions): Promise<DeployPlatform> {
	if (typeof options.platformArg === 'string') {
		if (!isDeployPlatform(options.platformArg)) {
			throw new CliError(
				`Invalid --platform value "${options.platformArg}". Valid options: ${DEPLOY_PLATFORMS.join(', ')}`,
			)
		}
		return options.platformArg
	}

	if (options.storedPlatform) {
		return options.storedPlatform
	}

	if (options.confirm || !isInteractiveTerminal()) {
		throw new CliError(
			'Missing deploy platform in --confirm mode. Provide --platform or run an interactive deploy first.',
		)
	}

	return await options.promptClient.select('Where do you want to deploy?', [
		{
			label: 'Kora Cloud (managed: database, files, backups and previews included)',
			value: 'kora-cloud',
		},
		{
			label: 'Fly.io',
			value: 'fly',
		},
		{
			label: 'Railway',
			value: 'railway',
		},
		{
			label: 'AWS ECS Fargate (production multi-instance)',
			value: 'aws-ecs',
		},
		{
			label: 'AWS Lightsail Containers (simple, cost-effective)',
			value: 'aws-lightsail',
		},
		{
			label: 'Render (coming soon)',
			value: 'render',
		},
		{
			label: 'Docker (self-hosted, coming soon)',
			value: 'docker',
		},
	])
}

function resolveAppName(
	argValue: unknown,
	storedValue: string | undefined,
	projectRoot: string,
	confirm: boolean,
): string {
	if (typeof argValue === 'string' && argValue.length > 0) {
		return sanitizeAppName(argValue)
	}

	if (storedValue && storedValue.length > 0) {
		return storedValue
	}

	if (confirm) {
		throw new CliError(
			'Missing app name in --confirm mode. Provide --app, or run an interactive deploy first.',
		)
	}

	return sanitizeAppName(basename(projectRoot))
}

function resolveRegion(
	argValue: unknown,
	storedValue: string | null | undefined,
	confirm: boolean,
): string | null {
	if (typeof argValue === 'string' && argValue.length > 0) return argValue
	if (storedValue !== undefined) return storedValue
	if (confirm) {
		throw new CliError(
			'Missing region in --confirm mode. Provide --region or run an interactive deploy first.',
		)
	}
	return 'iad'
}

function sanitizeAppName(value: string): string {
	const normalized = value
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-{2,}/g, '-')
		.replace(/^-|-$/g, '')

	if (normalized.length === 0) {
		return 'kora-app'
	}
	return normalized
}

async function requireProjectRoot(): Promise<string> {
	const projectRoot = await findProjectRoot()
	if (!projectRoot) {
		throw new InvalidProjectError(process.cwd())
	}
	return projectRoot
}

function isInteractiveTerminal(): boolean {
	return process.stdin.isTTY === true && process.stdout.isTTY === true
}

function configureAdapterContext(
	adapter: DeployAdapter,
	context: { projectRoot: string; appName: string; region: string | null },
): void {
	if (hasContextSetter(adapter)) {
		adapter.setContext(context)
	}
}

function detectDeployTarget(projectRoot: string): ProjectConfig['deployTarget'] {
	return existsSync(join(projectRoot, 'src-tauri')) ? 'sync-server' : 'full-stack'
}

function hasContextSetter(adapter: DeployAdapter): adapter is ContextAwareDeployAdapter {
	return typeof (adapter as ContextAwareDeployAdapter).setContext === 'function'
}

/**
 * Say what the deploy did, and only that: "completed" when the platform runs the app, the
 * remaining setup when it stopped short, and a URL only when one is known.
 */
export function reportDeployResult(
	logger: Pick<ReturnType<typeof createLogger>, 'success' | 'warn' | 'step'>,
	result: DeployResult,
): void {
	if (result.pendingSetup) {
		logger.warn(`Not deployed yet: ${result.pendingSetup}`)
		return
	}
	logger.success(
		result.liveUrl
			? `Deployment completed: ${result.liveUrl}`
			: 'Deployment completed. The platform did not report a public URL for it.',
	)
	if (result.syncUrl) {
		logger.step(`Sync endpoint: ${result.syncUrl}`)
	}
}
