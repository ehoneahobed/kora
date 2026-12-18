import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { importRuntimePackage } from './module-resolution'

const CLI_ROOT = resolve(__dirname, '../..')

describe('importRuntimePackage', () => {
	const dirs: string[] = []
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})

	test('loads an ES-module-only package (postgres 4) with its client as the default export', async () => {
		const loaded = (await importRuntimePackage('postgres', CLI_ROOT)) as { default?: unknown }
		expect(typeof loaded.default).toBe('function')
	})

	test('a package that resolves nowhere rejects with its name', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'kora-resolve-'))
		dirs.push(dir)
		writeFileSync(join(dir, 'package.json'), '{"name":"app"}')
		await expect(importRuntimePackage('kora-no-such-package-anywhere', dir)).rejects.toThrow(
			'Cannot resolve package "kora-no-such-package-anywhere"',
		)
	})
})
