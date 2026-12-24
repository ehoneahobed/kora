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
	expect(text(value)).toContain('Last replaced: no replacement has finished')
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
		'Last replaced: no replacement has finished in the last 5 attempts',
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
						{ id: 'db_2', status: 'failed', database: null },
					],
				},
			}),
		],
	})
	expect(projectData('prj_1', value).backups[0]).toMatchObject({
		operations: null,
		files: null,
		additionalDatabases: [
			{ id: 'db_1', status: 'verified', database: { tables: 2, rows: 7, bytes: 10 } },
			{ id: 'db_2', status: 'failed', database: null },
		],
	})
	expect(text(value)).toContain('1 table, 1 row')
	expect(text(value)).toContain('2 extra databases')
	// They can be replaced on their own, which this answer doesn't say.
	expect(text(value)).toContain("An extra database replaced on its own isn't shown here")
	expect(text(answer())).not.toContain('extra database')
})

test('a long list is cut in the text, never in the JSON', () => {
	const many = answer({
		backups: Array.from({ length: 13 }, (_, index) =>
			backup(`bkp_${index}`, '2026-12-23T01:00:00.000Z'),
		),
	})
	expect(projectData('prj_1', many).backups).toHaveLength(13)
	expect(text(many)).toContain('3 older ones are in --json')
	expect(text(many)).not.toContain('bkp_10')
})

test('not deployed, or without backups on this host, says so', () => {
	expect(text(answer({ deployed: false }))).toContain('Nothing is deployed to production yet')
	expect(text(answer({ available: false }))).toContain("Backups aren't set up on this Kora Cloud")
})

test('a full list is not said to be every backup there is: Kora Cloud lists only the newest 60', () => {
	const full = answer({
		backups: Array.from({ length: 60 }, (_, index) =>
			backup(`bkp_${index}`, '2026-12-23T01:00:00.000Z'),
		),
	})
	expect(text(full)).toContain('50 or more older ones: --json has the newest 60')
})

test('an attempt that may have changed production leaves no "never", and no count from before it', () => {
	const safety = backup('bkp_safety', '2026-12-23T10:01:00.000Z', { trigger: 'manual' })
	const failed = replacement({
		id: 'rep_2',
		status: 'failed',
		failure: 'It may already be running on it.',
		createdAt: '2026-12-23T10:00:00.000Z',
		finishedAt: '2026-12-23T10:05:00.000Z',
		retireAfter: null,
	})
	for (const replacements of [[failed], [failed, replacement()]]) {
		const value = answer({ backups: [safety, imported], replacements })
		expect(text(value)).not.toContain('never')
		expect(text(value)).not.toContain('Newest count')
		const after = backup('bkp_after', '2026-12-23T11:00:00.000Z')
		expect(text(answer({ backups: [after, safety], replacements }))).toContain(
			'as of the backup at 2026-12-23 11:00 UTC',
		)
	}
})

test('while production is being switched there is no count; before that there still is', () => {
	const own = backup('bkp_1', '2026-12-23T08:00:00.000Z')
	const during = (status: CloudReplacement['status']) =>
		text(
			answer({
				backups: [own],
				replacements: [replacement({ status, finishedAt: null, retireAfter: null })],
			}),
		)
	expect(during('switching')).not.toContain('Newest count')
	expect(during('restoring')).toContain('Newest count')
})

test('replaced data past its time is not said to be kept', () => {
	const value = answer({ replacements: [replacement({ retireAfter: '2026-12-23T10:00:00.000Z' })] })
	expect(text(value)).not.toContain('is kept until')
	expect(text(value)).toContain('was due to be deleted at 2026-12-23 10:00 UTC')
})

test('secrets in an error are taken out whatever form they come in', () => {
	for (const failure of [
		'https://user:s3cret@store.example/x failed',
		'postgres://kora:s3cret@db.example/app failed',
		'Authorization: Bearer s3cret failed',
		'PUT /c/f?sv=1&sig=s3cret failed',
	]) {
		const value = answer({
			backups: [backup('bkp_1', '2026-12-23T10:00:00.000Z', { status: 'failed', failure })],
			replacements: [replacement({ status: 'failed', failure })],
		})
		for (const out of [JSON.stringify(projectData('prj_1', value)), text(value)]) {
			expect(out).not.toContain('s3cret')
			expect(out).toContain('failed')
		}
	}
})

test('a backup that waited in the queue counts from when it started', () => {
	const waited = backup('bkp_waited', '2026-12-23T09:05:00.000Z', {
		startedAt: '2026-12-23T09:15:00.000Z',
	})
	expect(text(answer({ backups: [waited], replacements: [replacement()] }))).toContain(
		'as of the backup at 2026-12-23 09:15 UTC (3 hours ago)',
	)
})

const counted = (tableRows: unknown, tables = 4) =>
	backup('bkp_1', '2026-12-23T11:00:00.000Z', {
		report: {
			database: { bytes: 1024, tables, rows: 340, tableRows } as never,
			kora: { operations: 300 },
			files: null,
			checks: [],
			additionalDatabases: [
				{
					id: 'db_1',
					status: 'verified',
					database: {
						bytes: 10,
						tables: 1,
						rows: 7,
						tableRows: [{ name: 'public.ledger', rows: 7 }],
					},
				},
			],
		},
	})
const rows = [
	{ name: 'public.todos', rows: 1040 },
	{ name: 'audit.log', rows: 1 },
	{ name: 'public.operations', rows: 300, kora: true },
]
const tablesText = (value: CloudProjectBackups): string =>
	describeData(projectData('prj_1', value), now, { tables: true }).join('\n')

test('each table has its rows in the JSON, with those Kora keeps for itself marked', () => {
	expect(projectData('prj_1', answer({ backups: [counted(rows)] })).backups[0]).toMatchObject({
		database: {
			tables: 4,
			tableRows: [
				{ name: 'public.todos', rows: 1040, kora: false },
				{ name: 'audit.log', rows: 1, kora: false },
				{ name: 'public.operations', rows: 300, kora: true },
			],
		},
		additionalDatabases: [
			{ database: { tableRows: [{ name: 'public.ledger', rows: 7, kora: false }] } },
		],
	})
	expect(
		projectData('prj_1', answer({ backups: [imported] })).backups[0]?.database?.tableRows,
	).toBeNull()
})

test('--tables lists them under each backup, the extra databases apart; without it only totals show', () => {
	const value = answer({ backups: [counted(rows), imported] })
	expect(text(value)).not.toContain('todos')
	const lines = tablesText(value).split('\n')
	const at = lines.findIndex((line) => line.includes('bkp_1'))
	expect(lines.slice(at + 2, at + 9)).toEqual([
		'      1,040  todos',
		'          1  audit.log',
		'        300  operations (kept by Kora)',
		"      1 more table isn't listed",
		'      In extra database db_1:',
		'          7  ledger',
		expect.stringContaining('bkp_import'),
	])
	expect(lines.at(-1)).toBe('      Rows per table: not recorded for this backup')
})

test('a table name can not move the cursor or colour the terminal', () => {
	const value = answer({
		backups: [counted([{ name: 'public.a\u001b[2J\nb\u202e\u200b', rows: 1 }], 1)],
	})
	expect(tablesText(value)).toContain('a�[2J�b��')
	expect(projectData('prj_1', value).backups[0]?.database?.tableRows?.[0]?.name).toBe(
		'public.a�[2J�b��',
	)
})
