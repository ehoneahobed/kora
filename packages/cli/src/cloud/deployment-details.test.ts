import { expect, test } from 'vitest'
import type { CloudProjectOverview } from './cloud-client'
import { deploymentDetails, describeDetails } from './deployment-details'

const sha = 'a84f2de0123456789abcdef0123456789abcdef0'
const newer = 'b1c2d3e0123456789abcdef0123456789abcdef0'
const repository = {
	repository: 'acme/forms',
	productionBranch: 'main',
	automaticProductionDeployments: true,
}
const pushed = {
	id: 'dpl_1',
	releaseId: 'rel_1',
	createdAt: '2026-12-23T10:00:00.000Z',
	commitSha: sha,
	repository: 'acme/forms',
	branch: 'main',
	source: {
		startedBy: 'push',
		origin: { kind: 'git', repository: 'acme/forms', branch: 'main', commitSha: sha },
	},
}
const now = Date.parse('2026-12-23T10:05:00.000Z')

function overview(change: Partial<CloudProjectOverview>): CloudProjectOverview {
	return {
		project: { id: 'prj_1', name: 'Forms', slug: 'forms' },
		production: { publicUrl: 'https://forms.example', activeReleaseId: 'rel_1', running: pushed },
		latestDeployment: {
			id: 'dpl_1',
			releaseId: 'rel_1',
			status: 'ready',
			currentStage: 'ready',
		},
		latestCommitSha: sha,
		latestDeploymentSource: pushed.source,
		repository,
		githubProblem: null,
		buildingCommitSha: null,
		consoleUrl: 'https://console.example',
		...change,
	}
}

const lines = (value: CloudProjectOverview): string =>
	describeDetails(deploymentDetails(value), now).join('\n')

test('a version from a push names its commit, repository and branch', () => {
	expect(deploymentDetails(overview({}))).toEqual({
		project: { id: 'prj_1', name: 'Forms', slug: 'forms' },
		running: {
			deploymentId: 'dpl_1',
			releaseId: 'rel_1',
			createdAt: '2026-12-23T10:00:00.000Z',
			source: {
				kind: 'git',
				commit: sha,
				repository: 'acme/forms',
				branch: 'main',
				startedBy: 'push',
			},
		},
		latestDeployment: {
			deploymentId: 'dpl_1',
			releaseId: 'rel_1',
			status: 'ready',
			stage: 'ready',
			failure: null,
			source: {
				kind: 'git',
				commit: sha,
				repository: 'acme/forms',
				branch: 'main',
				startedBy: 'push',
			},
		},
		buildingCommit: null,
		repository: {
			status: 'connected',
			name: 'acme/forms',
			productionBranch: 'main',
			deployOnPush: true,
			problem: null,
		},
	})
	const text = lines(overview({}))
	expect(text).toContain('Running version: a84f2de from acme/forms (main), deployed 5 minutes ago')
	expect(text).toContain('Repository: acme/forms, production branch main')
	expect(text).toContain('Deploy on push: on')
	// The same deployment is not listed twice.
	expect(text).not.toContain('Latest deployment')
})

test('a version from the command line says so, with or without a commit, and never who uploaded it', () => {
	const uploaded = (commitSha: string | null) =>
		overview({
			production: {
				publicUrl: null,
				activeReleaseId: 'rel_1',
				running: {
					...pushed,
					commitSha,
					repository: null,
					branch: null,
					source: {
						startedBy: 'upload',
						origin: { kind: 'cli', uploadedBy: 'someone@example.com', commitSha },
					},
				},
			},
		})
	expect(lines(uploaded(sha))).toContain('Running version: a84f2de, uploaded with kora deploy')
	expect(lines(uploaded(null))).toContain(
		'Running version: uploaded with kora deploy (no clean commit)',
	)
	expect(JSON.stringify(deploymentDetails(uploaded(sha)))).not.toContain('someone@example.com')
})

test('a deployment under way or failed is listed beside the version that still runs', () => {
	const latest = (status: string, failure?: { code: string; message: string }) =>
		overview({
			latestDeployment: {
				id: 'dpl_2',
				releaseId: 'rel_2',
				status,
				currentStage: 'verifying',
				...(failure ? { failure } : {}),
			},
			latestCommitSha: newer,
			latestDeploymentSource: {
				startedBy: 'push',
				origin: { kind: 'git', repository: 'acme/forms', branch: 'main', commitSha: newer },
			},
		})
	expect(lines(latest('running'))).toContain('Running version: a84f2de')
	expect(lines(latest('running'))).toContain(
		'Latest deployment: running (verifying), b1c2d3e from acme/forms (main)',
	)
	const failed = latest('failed', { code: 'health', message: 'The app never answered.' })
	expect(lines(failed)).toContain('Latest deployment: failed, b1c2d3e')
	expect(lines(failed)).toContain('The app never answered.')
	expect(deploymentDetails(failed).latestDeployment?.failure).toEqual({
		code: 'health',
		message: 'The app never answered.',
	})
	expect(lines(overview({ buildingCommitSha: newer }))).toContain('Building: b1c2d3e')
})

test('a restart says why it was started', () => {
	const restarted = overview({
		production: {
			publicUrl: null,
			activeReleaseId: 'rel_1',
			running: { ...pushed, source: { ...pushed.source, startedBy: 'rollback' } },
		},
	})
	expect(lines(restarted)).toContain('deployed 5 minutes ago (rollback)')
})

test('a project never deployed and not connected says how to do both', () => {
	const fresh = overview({
		production: null,
		latestDeployment: null,
		latestCommitSha: null,
		latestDeploymentSource: null,
		repository: null,
	})
	expect(deploymentDetails(fresh)).toMatchObject({
		running: null,
		latestDeployment: null,
		repository: { status: 'not_connected', name: null, deployOnPush: null },
	})
	expect(lines(fresh)).toContain('Running version: none yet')
	expect(lines(fresh)).toContain(
		'Repository: not connected. `kora cloud repo connect` connects one.',
	)
	expect(lines(fresh)).not.toContain('Deploy on push')
})

test('deploying on push turned off, and a connection that stopped working, are both said', () => {
	const broken = overview({
		repository: { ...repository, automaticProductionDeployments: false },
		githubProblem: { reason: 'repository_removed' },
	})
	expect(lines(broken)).toContain('Deploy on push: off')
	expect(lines(broken)).toContain("Kora Cloud can't read this repository any more")
	expect(deploymentDetails(broken).repository.problem).toBe('repository_removed')
})

test('an older Kora Cloud without these fields gets no invented answers', () => {
	const old: CloudProjectOverview = {
		production: { publicUrl: 'https://forms.example' },
		latestDeployment: { status: 'ready' },
	}
	const details = deploymentDetails(old)
	expect(details.running).toEqual({
		deploymentId: null,
		releaseId: null,
		createdAt: null,
		source: { kind: 'unknown', commit: null, repository: null, branch: null, startedBy: null },
	})
	expect(details.repository).toEqual({
		status: 'unknown',
		name: null,
		productionBranch: null,
		deployOnPush: null,
		problem: null,
	})
	expect(details.project).toBeNull()
	expect(describeDetails(details, now)).toEqual([])
})

test('a kind of source this CLI does not know is unknown, not an error', () => {
	const image = overview({
		production: {
			publicUrl: null,
			activeReleaseId: 'rel_1',
			running: {
				...pushed,
				commitSha: null,
				source: { startedBy: 'image_push', origin: { kind: 'image' } },
			},
		},
	})
	expect(deploymentDetails(image).running?.source).toMatchObject({
		kind: 'unknown',
		startedBy: 'image_push',
	})
	expect(lines(image)).toContain('Running version: rel_1')
})

test('a host that does not say which deployment runs: the newest one does, when it is that release', () => {
	const older = overview({
		production: { publicUrl: 'https://forms.example', activeReleaseId: 'rel_1' },
	})
	expect(lines(older)).toContain('Running version: a84f2de from acme/forms (main)')
	expect(lines(older)).not.toContain('Latest deployment')
	const failed = overview({
		production: { publicUrl: 'https://forms.example', activeReleaseId: 'rel_1' },
		latestDeployment: {
			id: 'dpl_2',
			releaseId: 'rel_1',
			status: 'failed',
			currentStage: 'verifying',
		},
	})
	expect(lines(failed)).toContain('Running version: rel_1')
	expect(lines(failed)).toContain('Latest deployment: failed')
})
