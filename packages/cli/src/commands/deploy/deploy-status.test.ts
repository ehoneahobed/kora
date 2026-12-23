import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCommand } from 'citty'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { RailwayAdapter } from './adapters/railway-adapter'
import { deployCommand } from './deploy-command'
import { writeDeployState } from './state/deploy-state'

let publicUrl: string | null = 'https://forms.example'
const requests: string[] = []
const server = createServer((request, response) => {
	requests.push(`${request.method} ${request.url}`)
	response.setHeader('content-type', 'application/json')
	response.end(
		JSON.stringify({
			lines: [],
			project: { id: 'prj_1', name: 'Forms', slug: 'forms' },
			production: { publicUrl, activeReleaseId: 'rel_1', running: null },
			latestDeployment: { id: 'dpl_1', releaseId: 'rel_1', status: 'ready', currentStage: 'ready' },
			repository: null,
		}),
	)
})
const cwd = process.cwd()
let printed: string[] = []

beforeEach(async () => {
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const root = await mkdtemp(join(tmpdir(), 'kora-status-'))
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({ name: 'forms', dependencies: { korajs: '*' } }),
	)
	vi.stubEnv('KORA_CLOUD_API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
	vi.stubEnv('KORA_CLOUD_TOKEN', 'kcli_test')
	process.chdir(root)
	printed = []
	publicUrl = 'https://forms.example'
	requests.length = 0
	vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
		printed.push(String(chunk))
		return true
	})
	for (const method of ['log', 'warn', 'error'] as const)
		vi.spyOn(console, method).mockImplementation((...parts) => {
			printed.push(`${parts.join(' ')}\n`)
		})
})

afterEach(async () => {
	process.chdir(cwd)
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	await new Promise((resolve) => server.close(resolve))
})

async function run(...rawArgs: string[]): Promise<string> {
	await runCommand(deployCommand, { rawArgs })
	return printed.join('')
}

const status = (...args: string[]): Promise<string> => run('status', ...args)

/** What an earlier `kora deploy` from this folder left behind. */
async function deployedBefore(platform: string): Promise<void> {
	await writeDeployState(process.cwd(), {
		platform: platform as 'fly',
		appName: 'forms',
		region: null,
		projectRoot: process.cwd(),
		liveUrl: 'https://old.example',
		syncUrl: 'wss://old.example/kora-sync',
		databaseId: null,
		lastDeploymentId: 'dpl_old',
	})
}

async function link(): Promise<void> {
	await mkdir('.kora', { recursive: true })
	await writeFile(
		'.kora/cloud.json',
		JSON.stringify({ organizationId: 'org_1', projectId: 'prj_1' }),
	)
}

test('--json prints one object and nothing else, also in a linked folder that never deployed', async () => {
	await link()
	const report = JSON.parse(await status('--json'))
	expect(Object.keys(report)).toEqual([
		'schemaVersion',
		'platform',
		'app',
		'region',
		'state',
		'message',
		'liveUrl',
		'syncUrl',
		'lastDeploymentId',
		'alsoLinkedTo',
		'cloud',
	])
	expect(report).toMatchObject({
		schemaVersion: 1,
		platform: 'kora-cloud',
		app: 'forms',
		state: 'healthy',
		liveUrl: 'https://forms.example',
		syncUrl: 'wss://forms.example/kora-sync',
		cloud: { running: { releaseId: 'rel_1' }, repository: { status: 'not_connected' } },
	})
})

test('--json is an object too when nothing was ever deployed or linked', async () => {
	expect(JSON.parse(await status('--json'))).toMatchObject({
		schemaVersion: 1,
		platform: null,
		state: 'unknown',
		cloud: null,
	})
})

test('without --json the same facts are lines to read', async () => {
	await link()
	const text = await status()
	expect(text).toContain('Platform: kora-cloud')
	expect(text).toContain('Repository: not connected')
})

test('the addresses are the ones Kora Cloud gives now, never the ones saved at the last deploy', async () => {
	await link()
	await deployedBefore('kora-cloud')
	expect(JSON.parse(await status('--json'))).toMatchObject({
		liveUrl: 'https://forms.example',
		syncUrl: 'wss://forms.example/kora-sync',
		lastDeploymentId: 'dpl_old',
	})
	printed = []
	publicUrl = null
	expect(JSON.parse(await status('--json'))).toMatchObject({ liveUrl: null, syncUrl: null })
})

test('a folder last deployed elsewhere says it is linked to Kora Cloud too, and can ask it', async () => {
	await link()
	await deployedBefore('railway')
	vi.spyOn(RailwayAdapter.prototype, 'status').mockResolvedValue({
		state: 'healthy',
		message: 'Up.',
	})
	expect(await status()).toContain('kora deploy status --platform kora-cloud')
	printed = []
	expect(JSON.parse(await status('--json'))).toMatchObject({
		platform: 'railway',
		alsoLinkedTo: 'kora-cloud',
		liveUrl: 'https://old.example',
	})
	printed = []
	expect(JSON.parse(await status('--json', '--platform=kora-cloud'))).toMatchObject({
		platform: 'kora-cloud',
		alsoLinkedTo: null,
		liveUrl: 'https://forms.example',
		lastDeploymentId: null,
	})
	await expect(status('--platform=nowhere')).rejects.toThrow(/nowhere/)
})

test('logs and restart work in a folder that is only linked, as status suggests them there', async () => {
	await link()
	await run('restart')
	await run('logs')
	expect(printed.join('')).not.toContain('No deployment state found')
	expect(requests.some((request) => request.startsWith('POST'))).toBe(true)
	expect(requests.some((request) => request.includes('/logs'))).toBe(true)
})

test('rollback --platform acts on that platform or refuses, never on the one deployed to last', async () => {
	await link()
	await deployedBefore('railway')
	const rollback = vi.spyOn(RailwayAdapter.prototype, 'rollback').mockResolvedValue()
	await expect(run('rollback', 'dpl_x', '--platform=kora-cloud')).rejects.toThrow(/console/i)
	await run('rollback', 'dpl_x', '--platform=fly')
	expect(printed.join('')).toContain('Nothing was deployed to fly from this folder')
	expect(rollback).not.toHaveBeenCalled()
	await run('rollback', 'dpl_x')
	expect(rollback).toHaveBeenCalledWith('dpl_x')
})

test('a platform this folder never deployed to is said as that, with the project it is linked to', async () => {
	await link()
	expect(JSON.parse(await status('--json', '--platform=fly'))).toMatchObject({
		platform: null,
		message: 'Nothing was deployed to fly from this folder.',
		alsoLinkedTo: 'kora-cloud',
	})
})

test('the link to Kora Cloud is still said when the other platform cannot be asked', async () => {
	await link()
	await deployedBefore('railway')
	vi.spyOn(RailwayAdapter.prototype, 'status').mockRejectedValue(new Error('railway not found'))
	await expect(status()).rejects.toThrow('railway not found')
	expect(printed.join('')).toContain('kora deploy status --platform kora-cloud')
})
