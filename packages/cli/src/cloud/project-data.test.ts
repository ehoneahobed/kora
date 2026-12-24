import { expect, test } from 'vitest'
import type { CloudBackup, CloudProjectBackups, CloudReplacement } from './cloud-client'
import { describeData, projectData } from './project-data'

const now = Date.parse('2026-12-23T12:00:00.000Z')

function backup(id: string, createdAt: string, change: Partial<CloudBackup> = {}): CloudBackup {
	return {
		id,
		status: 'verified',
		trigger: 'schedule',
		createdAt,
		startedAt: createdAt,
		finishedAt: createdAt,
		failure: null,
		report: {
			database: { bytes: 2_097_152, tables: 12, rows: 4210 },
			kora: { operations: 980 },
			files: { count: 3, bytes: 1024 },
			checks: [],
		},
		...change,
	}
}

function replacement(change: Partial<CloudReplacement> = {}): CloudReplacement {
	return {
		id: 'rep_1',
		backupId: 'bkp_import',
		backupCreatedAt: '2026-12-23T08:50:00.000Z',
		status: 'done',
		failure: null,
		createdAt: '2026-12-23T09:00:00.000Z',
		finishedAt: '2026-12-23T09:14:00.000Z',
		retireAfter: '2026-12-30T09:14:00.000Z',
		...change,
	}
}

const imported = backup('bkp_import', '2026-12-23T08:50:00.000Z', { trigger: 'import' })

function answer(change: Partial<CloudProjectBackups> = {}): CloudProjectBackups {
	return { available: true, deployed: true, backups: [], replacements: [], ...change }
}

const text = (value: CloudProjectBackups): string =>
	describeData(projectData('prj_1', value), now).join('\n')

test('a finished replacement names the import production was loaded from', () => {
	const value = answer({ backups: [imported], replacements: [replacement()] })
	expect(projectData('prj_1', value)).toMatchObject({
		schemaVersion: 1,
		project: { id: 'prj_1' },
		lastReplacement: {
			id: 'rep_1',
			finishedAt: '2026-12-23T09:14:00.000Z',
			from: { backupId: 'bkp_import', kind: 'import', createdAt: '2026-12-23T08:50:00.000Z' },
		},
	})
	expect(text(value)).toContain(
		'Last replaced: 2026-12-23 09:14 UTC, with the import of 2026-12-23 08:50 UTC (bkp_import)',
	)
	expect(text(value)).toContain('The data it replaced is kept until 2026-12-30 09:14 UTC')
})

test('a replacement from a backup says backup, and one no longer listed is not guessed at', () => {
	const own = answer({
		backups: [backup('bkp_import', '2026-12-23T08:50:00.000Z')],
		replacements: [replacement()],
	})
	expect(text(own)).toContain('with the backup of 2026-12-23 08:50 UTC')
	const gone = answer({ replacements: [replacement()] })
	expect(projectData('prj_1', gone).lastReplacement?.from.kind).toBeNull()
	expect(text(gone)).toContain('with the backup or import of 2026-12-23 08:50 UTC')
})

test('no backups and no replacement', () => {
	expect(text(answer())).toContain('Last replaced: never')
	expect(text(answer())).toContain('Backups: none yet')
	expect(projectData('prj_1', answer())).toMatchObject({
		lastReplacement: null,
		replacements: [],
		backups: [],
	})
})

test('an import that is not live yet is listed, and is not said to be in production', () => {
	const value = answer({
		backups: [imported, backup('bkp_1', '2026-12-23T03:00:00.000Z')],
	})
	expect(text(value)).toContain('Last replaced: never')
	expect(text(value)).toMatch(/2026-12-23 08:50 UTC {2}import +verified/)
	// The count is of production's own backup, never of the import.
	expect(text(value)).toContain(
		'Newest count: 12 tables, 4,210 rows, as of the backup at 2026-12-23 03:00 UTC (9 hours ago)',
	)
})

test('a failed replacement shows what Kora Cloud says of it, beside the last one that finished', () => {
	const value = answer({
		backups: [imported],
		replacements: [
			replacement({
				id: 'rep_2',
				status: 'failed',
				failure: 'It may already be running on it.',
				createdAt: '2026-12-23T10:00:00.000Z',
				finishedAt: '2026-12-23T10:05:00.000Z',
				retireAfter: null,
			}),
			replacement(),
		],
	})
	expect(text(value)).toContain('Last replaced: 2026-12-23 09:14 UTC')
	expect(text(value)).toContain('A later attempt failed at 2026-12-23 10:05 UTC')
	expect(text(value)).toContain('It may already be running on it.')
	// One that failed before the last finished replacement is history.
	const older = answer({
		replacements: [replacement(), replacement({ id: 'rep_0', status: 'failed', failure: 'Old.' })],
	})
	expect(text(older)).not.toContain('Old.')
})

test('a replacement under way says how far it is', () => {
	const value = answer({
		backups: [imported],
		replacements: [replacement({ status: 'restoring', finishedAt: null, retireAfter: null })],
	})
	expect(text(value)).toContain('Last replaced: never')
	expect(text(value)).toContain('Being replaced now (restoring), with the import of')
	expect(projectData('prj_1', value)).toMatchObject({
		lastReplacement: null,
		replacements: [{ status: 'restoring', finishedAt: null }],
	})
})

test('a backup from before the last replacement is not a count of the data there now', () => {
	// The safety copy: taken during the replacement, of the data that was replaced.
	const safety = backup('bkp_safety', '2026-12-23T09:01:00.000Z', { trigger: 'manual' })
	const before = answer({ backups: [safety, imported], replacements: [replacement()] })
	expect(text(before)).not.toContain('Newest count')
	const after = backup('bkp_after', '2026-12-23T11:00:00.000Z')
	expect(
		text(answer({ backups: [after, safety, imported], replacements: [replacement()] })),
	).toContain('as of the backup at 2026-12-23 11:00 UTC (1 hour ago)')
})

test('five attempts without a finished one do not mean never: Kora Cloud lists only the last five', () => {
	const failed = Array.from({ length: 5 }, (_, index) =>
		replacement({ id: `rep_${index}`, status: 'failed', failure: 'No.' }),
	)
	expect(text(answer({ replacements: failed }))).toContain(
		'Last replaced: not in the last 5 attempts',
	)
})

test('an older Kora Cloud that does not list replacements is not taken to mean never', () => {
	const { replacements: _, ...older } = answer()
	expect(projectData('prj_1', older)).toMatchObject({ replacements: null, lastReplacement: null })
	expect(text(older)).toContain("Last replaced: this Kora Cloud doesn't say")
})

test('no link or token gets out, wherever it stands', () => {
	const value = answer({
		backups: [
			backup('bkp_up', '2026-12-23T11:00:00.000Z', {
				trigger: 'import',
				status: 'running',
				report: null,
				upload: { url: 'https://store.example/f?sig=secret', expiresAt: 'x', method: 'azure' },
			}),
			backup('bkp_bad', '2026-12-23T10:00:00.000Z', {
				status: 'failed',
				report: null,
				failure: 'GET https://store.example/f?sv=1&sig=secret answered 403.',
			}),
		],
		replacements: [
			replacement({ status: 'failed', failure: 'See https://store.example/f?sig=secret' }),
		],
	})
	Object.assign(value, { exports: [{ url: 'https://store.example/f?sig=secret' }] })
	for (const out of [JSON.stringify(projectData('prj_1', value)), text(value)]) {
		expect(out).not.toContain('secret')
		expect(out).not.toContain('sig=')
	}
	expect(text(value)).toContain('answered 403.')
})

test('extra databases are listed with their own totals', () => {
	const value = answer({
		backups: [
			backup('bkp_1', '2026-12-23T11:00:00.000Z', {
				report: {
					database: { bytes: 1024, tables: 1, rows: 1 },
					kora: null,
					files: null,
					checks: [],
					additionalDatabases: [
						{ id: 'db_1', status: 'verified', database: { bytes: 10, tables: 2, rows: 7 } },
					],
				},
			}),
		],
	})
	expect(projectData('prj_1', value).backups[0]).toMatchObject({
		operations: null,
		files: null,
		additionalDatabases: [{ id: 'db_1', status: 'verified', tables: 2, rows: 7, bytes: 10 }],
	})
	expect(text(value)).toContain('1 table, 1 row')
	expect(text(value)).toContain('1 extra database')
})

test('a long list is cut in the text, never in the JSON', () => {
	const many = answer({
		backups: Array.from({ length: 13 }, (_, index) =>
			backup(`bkp_${index}`, '2026-12-23T01:00:00.000Z'),
		),
	})
	expect(projectData('prj_1', many).backups).toHaveLength(13)
	expect(text(many)).toContain('3 older ones: --json lists them all')
	expect(text(many)).not.toContain('bkp_10')
})

test('not deployed, or without backups on this host, says so', () => {
	expect(text(answer({ deployed: false }))).toContain('Nothing is deployed to production yet')
	expect(text(answer({ available: false }))).toContain("Backups aren't set up on this Kora Cloud")
})
