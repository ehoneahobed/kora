import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { KoraCloudClient } from '../../cloud/cloud-client'
import { runCloudData } from './data-command'

afterEach(() => {
	vi.restoreAllMocks()
})

async function run(json: boolean, linked = true): Promise<{ printed: string; asked: string[] }> {
	const projectRoot = await mkdtemp(join(tmpdir(), 'kora-data-'))
	if (linked) {
		await mkdir(join(projectRoot, '.kora'))
		await writeFile(
			join(projectRoot, '.kora/cloud.json'),
			JSON.stringify({ organizationId: 'org_1', projectId: 'prj/1' }),
		)
	}
	const asked: string[] = []
	const printed: string[] = []
	vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
		printed.push(String(chunk))
		return true
	})
	vi.spyOn(console, 'log').mockImplementation((...parts) => {
		printed.push(`${parts.join(' ')}\n`)
	})
	const client = new KoraCloudClient('https://api.example', 'kcli_x', (async (
		url: string,
		init?: RequestInit,
	) => {
		asked.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`)
		return Response.json({ available: true, deployed: true, backups: [], replacements: [] })
	}) as typeof fetch)
	await runCloudData({ projectRoot, client, json })
	return { printed: printed.join(''), asked }
}

test('--json prints one object and nothing else, from one read', async () => {
	const { printed, asked } = await run(true)
	expect(Object.keys(JSON.parse(printed))).toEqual([
		'schemaVersion',
		'project',
		'deployed',
		'backupsAvailable',
		'lastReplacement',
		'replacements',
		'backups',
	])
	expect(asked).toEqual(['GET /v1/projects/prj%2F1/backups'])
})

test('without --json it is text', async () => {
	expect((await run(false)).printed).toContain('Last replaced: never')
})

test('a folder that is not linked says so', async () => {
	await expect(run(false, false)).rejects.toThrow(/not linked/)
})
