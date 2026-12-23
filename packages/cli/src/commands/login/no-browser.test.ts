import { runCommand } from 'citty'
import { expect, test, vi } from 'vitest'
import { loginCommand } from './login-command'

const { opened } = vi.hoisted(() => ({ opened: [] as string[] }))
vi.mock('../../utils/open-browser', () => ({ openBrowser: (url: string) => opened.push(url) }))
vi.mock('../../cloud/credentials', () => ({
	readCredentials: async () => null,
	resolveApiUrl: () => 'https://api.example',
	credentialsPath: () => '/nowhere',
	writeCredentials: async () => '/nowhere',
	deleteCredentials: async () => undefined,
}))

test('kora login --no-browser only prints the link', async () => {
	vi.spyOn(console, 'log').mockImplementation(() => undefined)
	vi.stubGlobal('fetch', async (url: string) =>
		Response.json(
			url.endsWith('/poll')
				? { status: 'approved', token: 't', email: 'a@example.com' }
				: {
						loginId: 'l',
						pollSecret: 's',
						userCode: 'AB',
						verificationUrl: 'https://console.example/x',
						expiresIn: 60,
						interval: 1,
					},
		),
	)
	await runCommand(loginCommand, { rawArgs: ['--no-browser'] })
	expect(opened).toEqual([])
	await runCommand(loginCommand, { rawArgs: [] })
	expect(opened).toEqual(['https://console.example/x'])
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})
