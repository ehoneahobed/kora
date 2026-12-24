import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCommand, runCommand } from 'citty'
import { expect, test } from 'vitest'
import { KoraCloudClient } from '../../cloud/cloud-client'
import { readArgs } from '../../utils/argv'
import type { Logger } from '../../utils/logger'
import { confirmed, runRepoAutoDeploy, runRepoConnect, runRepoDisconnect } from './cloud-command'

interface Answers {
	overview?: Record<string, unknown>
	missingRoutes?: boolean
	apiUrl?: string
	linked?: boolean
	confirm?: boolean
}

async function setup(answers: Answers = {}) {
	const projectRoot = await mkdtemp(join(tmpdir(), 'kora-repo-'))
	if (answers.linked !== false) {
		await mkdir(join(projectRoot, '.kora'), { recursive: true })
		await writeFile(
			join(projectRoot, '.kora/cloud.json'),
			JSON.stringify({ organizationId: 'org_1', projectId: 'prj/1' }),
		)
	}
	const lines: string[] = []
	const questions: string[] = []
	const opened: string[] = []
	const changes: Array<{ request: string; body: unknown }> = []
	const push = (message: string) => {
		lines.push(message)
	}
	const logger: Logger = {
		info: push,
		success: push,
		warn: push,
		error: push,
		step: push,
		blank: () => undefined,
		banner: () => undefined,
	}
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		const { pathname } = new URL(url)
		const method = init?.method ?? 'GET'
		if (method === 'GET' && pathname === '/v1/projects/prj%2F1/overview')
			return Response.json({
				project: { id: 'prj/1', name: 'Forms', slug: 'forms' },
				production: null,
				latestDeployment: null,
				repository: {
					repository: 'acme/forms',
					productionBranch: 'main',
					automaticProductionDeployments: true,
				},
				...answers.overview,
			})
		changes.push({
			request: `${method} ${pathname}`,
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
		})
		if (answers.missingRoutes)
			return Response.json(
				{ error: { code: 'route_not_found', message: 'The requested route does not exist.' } },
				{ status: 404 },
			)
		return Response.json({})
	}) as typeof fetch
	const options = {
		projectRoot,
		logger,
		client: new KoraCloudClient(answers.apiUrl ?? 'https://api.example', 'kcli_x', fetchImpl),
		interactive: true,
		confirm: async (message: string) => {
			questions.push(message)
			return answers.confirm ?? true
		},
		openBrowser: (url: string) => {
			opened.push(url)
		},
	}
	return { options, lines, questions, opened, changes, text: () => lines.join('\n') }
}

test('connect opens the console page for the linked project, and prints it too', async () => {
	const cloud = await setup({
		overview: { repository: null, consoleUrl: 'https://console.example' },
	})
	await runRepoConnect(cloud.options)
	const address = 'https://console.example/connect/github?project=prj%2F1'
	expect(cloud.opened).toEqual([address])
	expect(cloud.text()).toContain(address)
	expect(cloud.changes).toEqual([])
})

test('connect says which repository is connected now, and only prints the page when asked to', async () => {
	const cloud = await setup({ overview: { consoleUrl: 'https://console.example' } })
	await runRepoConnect({ ...cloud.options, browser: false })
	expect(cloud.opened).toEqual([])
	expect(cloud.text()).toContain('Connected now: acme/forms')
	expect(cloud.text()).toContain('https://console.example/connect/github?project=prj%2F1')
})

test('an older Kora Cloud: its console is known by name, any other one is not guessed', async () => {
	const hosted = await setup({ apiUrl: 'https://api.koracloud.app' })
	await runRepoConnect(hosted.options)
	expect(hosted.opened).toEqual(['https://console.koracloud.app/connect/github?project=prj%2F1'])
	const other = await setup({ apiUrl: 'https://api.staging.example' })
	await expect(runRepoConnect(other.options)).rejects.toThrow(/Open this project's Settings/)
	expect(other.opened).toEqual([])
})

test('an address that is not a web page is never opened', async () => {
	const cloud = await setup({ overview: { consoleUrl: 'file:///etc' } })
	await expect(runRepoConnect(cloud.options)).rejects.toThrow(/Open this project's Settings/)
	expect(cloud.opened).toEqual([])
})

test('disconnect asks first, naming the repository and what it stops', async () => {
	const cloud = await setup()
	await runRepoDisconnect(cloud.options)
	expect(cloud.questions[0]).toContain('acme/forms')
	expect(cloud.text()).toContain('A push that is waiting, building or deploying is stopped')
	expect(cloud.changes).toEqual([{ request: 'DELETE /v1/projects/prj%2F1/repository', body: null }])
	const declined = await setup({ confirm: false })
	await runRepoDisconnect(declined.options)
	expect(declined.changes).toEqual([])
	expect(declined.text()).toContain('Nothing was changed')
})

test('without a terminal a change needs --confirm, which then asks nothing', async () => {
	const cloud = await setup()
	const options = { ...cloud.options, interactive: false }
	await expect(runRepoDisconnect(options)).rejects.toThrow(/--confirm/)
	await expect(runRepoAutoDeploy('off', options)).rejects.toThrow(/--confirm/)
	expect(cloud.changes).toEqual([])
	await runRepoDisconnect({ ...options, confirmed: true })
	expect(cloud.changes).toHaveLength(1)
	expect(cloud.questions).toEqual([])
})

test('auto-deploy turns deploying on push on or off, and does nothing when it is so already', async () => {
	const cloud = await setup()
	await runRepoAutoDeploy('off', cloud.options)
	expect(cloud.changes).toEqual([
		{
			request: 'PUT /v1/projects/prj%2F1/repository/production-deployments',
			body: { enabled: false },
		},
	])
	const already = await setup()
	await runRepoAutoDeploy('on', already.options)
	expect(already.changes).toEqual([])
	expect(already.questions).toEqual([])
	expect(already.text()).toContain('already on')
	await expect(runRepoAutoDeploy('maybe', cloud.options)).rejects.toThrow(/on or off.*got "maybe"/)
	await expect(runRepoAutoDeploy('', cloud.options)).rejects.toThrow(/auto-deploy on\|off\.$/)
})

test('nothing connected: there is nothing to disconnect or switch', async () => {
	const cloud = await setup({ overview: { repository: null } })
	await runRepoDisconnect(cloud.options)
	expect(cloud.text()).toContain('No repository is connected')
	await expect(runRepoAutoDeploy('on', cloud.options)).rejects.toThrow(/No repository is connected/)
	expect(cloud.changes).toEqual([])
})

test('a Kora Cloud without these routes says so instead of "route does not exist"', async () => {
	const cloud = await setup({ missingRoutes: true })
	await expect(runRepoDisconnect(cloud.options)).rejects.toThrow(/doesn't support this/)
	await expect(runRepoAutoDeploy('off', cloud.options)).rejects.toThrow(/doesn't support this/)
})

test('a folder that is not linked says to deploy first', async () => {
	const cloud = await setup({ linked: false })
	await expect(runRepoConnect(cloud.options)).rejects.toThrow(/not linked/)
})

test('only a plain --confirm is a yes, however else it is written', async () => {
	const seen: boolean[] = []
	const command = defineCommand({
		args: {
			state: { type: 'positional', valueHint: 'on|off', required: false },
			confirm: { type: 'boolean' },
		},
		run: ({ args, rawArgs }) => {
			seen.push(confirmed(rawArgs, args, 1))
		},
	})
	const read = async (...typed: string[]) => {
		const rawArgs = await readArgs(command, typed)
		await runCommand(command, { rawArgs })
		return seen.pop()
	}
	expect(await read('off', '--confirm')).toBe(true)
	expect(await read('--confirm', 'off')).toBe(true)
	expect(await read('off', '--confirm=true')).toBe(true)
	expect(await read('off')).toBe(false)
	expect(await read('off', '--confirm', 'false')).toBe(false)
	expect(await read('off', '--confirm=false')).toBe(false)
	expect(await read('off', '--no-confirm')).toBe(false)
	await expect(read('off', '--confirm=false', '--confirm')).rejects.toThrow(/both/)
	await expect(read('off', '--confirm=no')).rejects.toThrow(/--confirm=no/)
	await expect(read('off', '--confirm', 'no')).rejects.toThrow(/--confirm no/)
})
