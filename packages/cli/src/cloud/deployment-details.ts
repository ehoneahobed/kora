import type {
	CloudDeploymentItem,
	CloudDeploymentSource,
	CloudProjectOverview,
} from './cloud-client'

/**
 * Where a version's code came from. `unknown` covers a source nothing was recorded for, and a kind
 * newer than this CLI. A field is null when it doesn't apply or Kora Cloud doesn't say.
 */
export interface VersionSource {
	kind: 'git' | 'cli' | 'unknown'
	/** Null for an upload that wasn't one clean commit: changes not committed, or no git at all. */
	commit: string | null
	repository: string | null
	branch: string | null
	/** What started the deployment: `push`, `upload`, `rollback` and so on. More may be added. */
	startedBy: string | null
}

/**
 * What `kora deploy status` knows about a project on Kora Cloud. Printed as it is by `--json`, so
 * fields are only ever added (see docs/api/cli.md).
 */
export interface CloudDeploymentDetails {
	project: { id: string; name: string; slug: string } | null
	/** The version production runs, null when nothing does yet. */
	running: {
		deploymentId: string | null
		releaseId: string | null
		createdAt: string | null
		source: VersionSource
	} | null
	/** The newest deployment: the running version's own, unless a newer one is under way or didn't make it. */
	latestDeployment: {
		deploymentId: string | null
		releaseId: string | null
		status: string
		stage: string | null
		failure: { code: string; message: string } | null
		source: VersionSource
	} | null
	/** The commit of a push being built, which has no deployment yet. */
	buildingCommit: string | null
	repository: {
		/** `unknown` when this Kora Cloud is too old to say. */
		status: 'connected' | 'not_connected' | 'unknown'
		name: string | null
		productionBranch: string | null
		deployOnPush: boolean | null
		/** Why Kora Cloud can't build from it at the moment, such as `repository_removed`. */
		problem: string | null
	}
}

export function deploymentDetails(overview: CloudProjectOverview): CloudDeploymentDetails {
	const { production, latestDeployment, repository } = overview
	const running = production?.running ?? null
	// Without word of which deployment runs, the newest one does if it made that very release live.
	const newestRuns =
		!running &&
		latestDeployment?.status === 'ready' &&
		latestDeployment.releaseId !== undefined &&
		latestDeployment.releaseId === production?.activeReleaseId
	const latestSource = versionSource(overview.latestDeploymentSource, {
		commitSha: overview.latestCommitSha,
	})
	// An older Kora Cloud says only that production has an address, not what runs there.
	const live =
		production !== null &&
		(production.activeReleaseId === undefined
			? production.publicUrl !== null
			: production.activeReleaseId !== null)
	return {
		project: overview.project ?? null,
		running: live
			? {
					deploymentId: running?.id ?? (newestRuns ? latestDeployment.id : null) ?? null,
					releaseId: running?.releaseId ?? production.activeReleaseId ?? null,
					createdAt: running?.createdAt ?? null,
					source: newestRuns ? latestSource : versionSource(running?.source, running),
				}
			: null,
		latestDeployment: latestDeployment
			? {
					deploymentId: latestDeployment.id ?? null,
					releaseId: latestDeployment.releaseId ?? null,
					status: latestDeployment.status,
					stage: latestDeployment.currentStage ?? null,
					failure: latestDeployment.failure
						? { code: latestDeployment.failure.code, message: latestDeployment.failure.message }
						: null,
					source: latestSource,
				}
			: null,
		buildingCommit: overview.buildingCommitSha ?? null,
		repository: {
			status:
				repository === undefined ? 'unknown' : repository === null ? 'not_connected' : 'connected',
			name: repository?.repository ?? null,
			productionBranch: repository?.productionBranch ?? null,
			deployOnPush: repository?.automaticProductionDeployments ?? null,
			problem: overview.githubProblem?.reason ?? null,
		},
	}
}

function versionSource(
	source: CloudDeploymentSource | null | undefined,
	item: Partial<Pick<CloudDeploymentItem, 'commitSha' | 'repository' | 'branch'>> | null,
): VersionSource {
	const origin = source?.origin
	return {
		kind: origin?.kind === 'git' || origin?.kind === 'cli' ? origin.kind : 'unknown',
		commit: origin?.commitSha ?? item?.commitSha ?? null,
		repository: origin?.repository ?? item?.repository ?? null,
		branch: origin?.branch ?? item?.branch ?? null,
		startedBy: source?.startedBy ?? null,
	}
}

/** The same facts as lines to read. What Kora Cloud doesn't say is left out, never guessed. */
export function describeDetails(
	details: CloudDeploymentDetails,
	now: number = Date.now(),
): string[] {
	const lines: string[] = []
	const { running, latestDeployment, repository } = details
	const saysVersion = details.project !== null || running?.releaseId != null
	if (running === null && saysVersion) lines.push('Running version: none yet')
	if (running?.releaseId) {
		const when = running.createdAt ? `, deployed ${ago(running.createdAt, now)}` : ''
		lines.push(
			`Running version: ${versionName(running.source) ?? running.releaseId}${when}${rerun(running.source)}`,
		)
	}
	if (latestDeployment?.deploymentId && latestDeployment.deploymentId !== running?.deploymentId) {
		const stage =
			latestDeployment.status === 'running' && latestDeployment.stage
				? ` (${latestDeployment.stage})`
				: ''
		const name = versionName(latestDeployment.source) ?? latestDeployment.releaseId
		lines.push(
			`Latest deployment: ${latestDeployment.status}${stage}${name ? `, ${name}` : ''}${rerun(latestDeployment.source)}`,
		)
		if (latestDeployment.failure) lines.push(`Why it failed: ${latestDeployment.failure.message}`)
	}
	if (details.buildingCommit) lines.push(`Building: ${shortCommit(details.buildingCommit)}`)
	if (repository.status === 'not_connected')
		lines.push('Repository: not connected. `kora cloud repo connect` connects one.')
	if (repository.status === 'connected') {
		lines.push(`Repository: ${repository.name}, production branch ${repository.productionBranch}`)
		if (repository.problem)
			lines.push(
				`${PROBLEMS[repository.problem] ?? "Kora Cloud can't build from this repository right now."} The project's overview in the console says what to do.`,
			)
		if (repository.deployOnPush !== null)
			lines.push(`Deploy on push: ${repository.deployOnPush ? 'on' : 'off'}`)
	}
	return lines
}

const PROBLEMS: Readonly<Record<string, string>> = {
	installation_deleted: 'Kora Cloud was uninstalled from this GitHub account.',
	installation_suspended: 'Kora Cloud is suspended on this GitHub account.',
	repository_deleted: 'This repository was deleted on GitHub.',
	repository_removed: "Kora Cloud can't read this repository any more.",
	repository_archived: 'This repository is archived on GitHub.',
	production_branch_deleted: 'The production branch was deleted on GitHub.',
}

/** Starts worth naming: the others are the ordinary way a version from that source goes live. */
const RERUNS: Readonly<Record<string, string>> = {
	rollback: 'rollback',
	redeploy: 'deployed again',
	rebuild: 'rebuilt',
	settings: 'restarted for changed settings',
	always_on: 'restarted to change always-on',
	address: 'restarted for a new address',
	secrets: 'restarted for changed credentials',
	database: 'restarted for a database change',
}

function rerun(source: VersionSource): string {
	const why = source.startedBy ? RERUNS[source.startedBy] : undefined
	return why ? ` (${why})` : ''
}

function versionName(source: VersionSource): string | null {
	const commit = source.commit ? shortCommit(source.commit) : null
	if (source.kind === 'cli')
		return commit
			? `${commit}, uploaded with kora deploy`
			: 'uploaded with kora deploy (no clean commit)'
	if (!commit) return null
	return `${commit}${source.repository ? ` from ${source.repository}` : ''}${source.branch ? ` (${source.branch})` : ''}`
}

function shortCommit(commit: string): string {
	return commit.slice(0, 7)
}

/** "3 minutes ago", for a reading's time. */
export function ago(at: string, now: number = Date.now()): string {
	const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000))
	if (minutes < 1) return 'just now'
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
	const hours = Math.round(minutes / 60)
	if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`
	return `${Math.round(hours / 24)} days ago`
}
