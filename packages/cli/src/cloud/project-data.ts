import { formatBytes } from '../utils/format-bytes'
import type { CloudBackup, CloudProjectBackups, CloudReplacement } from './cloud-client'
import { ago } from './deployment-details'

/** What one database's copy holds. */
export interface DatabaseTotals {
	tables: number
	rows: number
	bytes: number
}

export interface BackupDetails {
	id: string
	/** `queued`, `running`, `verified`, `failed`, or `expired` when its copy has been deleted. */
	status: string
	/** `schedule`, `manual`, or `import` for data brought in with `kora import`. More may be added. */
	trigger: string
	createdAt: string
	startedAt: string | null
	finishedAt: string | null
	failure: string | null
	/** Null until it is known, as for a backup still running. */
	database: DatabaseTotals | null
	/** Entries in Kora's operation log, null when the database holds none. */
	operations: number | null
	/** `included` is false for an app whose files are on a volume, which a backup can't copy. */
	files: { included: boolean; count: number; bytes: number } | null
	additionalDatabases: Array<{ id: string; status: string } & Partial<DatabaseTotals>>
}

export interface ReplacementDetails {
	id: string
	/** `queued`, `backing_up`, `restoring`, `switching`, `done` or `failed`. */
	status: string
	failure: string | null
	createdAt: string
	finishedAt: string | null
	/** The backup the data came from. `kind` is null when that backup is no longer listed. */
	from: { backupId: string; kind: 'import' | 'backup' | null; createdAt: string }
	/** Until when the data it replaced is kept, null when it isn't, or isn't known. */
	replacedDataKeptUntil: string | null
}

/**
 * What `kora cloud data` knows. Printed as it is by `--json`, so fields are only ever added (see
 * docs/api/cli.md). Built field by field: what Kora Cloud answers can hold links that open the
 * data, such as an import's upload link.
 */
export interface ProjectData {
	schemaVersion: 1
	project: { id: string }
	deployed: boolean
	/** Whether this Kora Cloud makes backups at all. */
	backupsAvailable: boolean
	/** The newest finished replacement among `replacements`. */
	lastReplacement: ReplacementDetails | null
	/** Kora Cloud's newest attempts (five), newest first. Null when it is too old to say. */
	replacements: ReplacementDetails[] | null
	/** Newest first. */
	backups: BackupDetails[]
}

export function projectData(projectId: string, answer: CloudProjectBackups): ProjectData {
	const kinds = new Map(answer.backups.map((backup) => [backup.id, backupKind(backup.trigger)]))
	const replacements =
		answer.replacements?.map((entry) => replacementDetails(entry, kinds.get(entry.backupId))) ??
		null
	return {
		schemaVersion: 1,
		project: { id: projectId },
		deployed: answer.deployed,
		backupsAvailable: answer.available,
		lastReplacement: replacements?.find((entry) => entry.status === 'done') ?? null,
		replacements,
		backups: answer.backups.map(backupDetails),
	}
}

function backupKind(trigger: string): 'import' | 'backup' {
	return trigger === 'import' ? 'import' : 'backup'
}

function replacementDetails(
	entry: CloudReplacement,
	kind: 'import' | 'backup' | undefined,
): ReplacementDetails {
	return {
		id: entry.id,
		status: entry.status,
		failure: withoutLinkSecrets(entry.failure),
		createdAt: entry.createdAt,
		finishedAt: entry.finishedAt,
		from: { backupId: entry.backupId, kind: kind ?? null, createdAt: entry.backupCreatedAt },
		replacedDataKeptUntil: entry.retireAfter,
	}
}

function backupDetails(backup: CloudBackup): BackupDetails {
	const report = backup.report
	return {
		id: backup.id,
		status: backup.status,
		trigger: backup.trigger,
		createdAt: backup.createdAt,
		startedAt: backup.startedAt,
		finishedAt: backup.finishedAt,
		failure: withoutLinkSecrets(backup.failure),
		database: report?.database ? totals(report.database) : null,
		operations: report?.kora?.operations ?? null,
		files: report?.files
			? {
					included: report.files.included !== false,
					count: report.files.count,
					bytes: report.files.bytes,
				}
			: null,
		additionalDatabases: (report?.additionalDatabases ?? []).map((entry) => ({
			id: entry.id,
			status: entry.status,
			...(entry.database ? totals(entry.database) : {}),
		})),
	}
}

function totals(database: DatabaseTotals): DatabaseTotals {
	return { tables: database.tables, rows: database.rows, bytes: database.bytes }
}

/** An error can quote the address it failed on. A storage link's signature is in its query. */
function withoutLinkSecrets(text: string | null): string | null {
	return text?.replace(/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, '$1') ?? null
}

/** How many backups the text lists. `--json` has them all. */
const SHOWN = 10
/** Kora Cloud lists this many replacement attempts, so an older one may be missing. */
const LISTED_REPLACEMENTS = 5

/** The same facts as lines to read. A count is always said to be a backup's, never production's now. */
export function describeData(data: ProjectData, now: number = Date.now()): string[] {
	const lines: string[] = []
	if (!data.deployed) lines.push('Nothing is deployed to production yet')
	lines.push(...describeReplacements(data))
	const counted = newestCount(data)
	if (counted?.database)
		lines.push(
			`Newest count: ${rowsIn(counted.database)}, as of the backup at ${time(counted.createdAt)} (${ago(counted.createdAt, now)})`,
		)
	if (!data.backupsAvailable) lines.push("Backups aren't set up on this Kora Cloud")
	if (data.backups.length > 0) {
		lines.push('Backups:')
		for (const backup of data.backups.slice(0, SHOWN)) lines.push(...describeBackup(backup))
		const older = data.backups.length - SHOWN
		if (older > 0)
			lines.push(`  ${older} older one${older === 1 ? '' : 's'}: --json lists them all`)
	} else if (data.backupsAvailable) lines.push('Backups: none yet')
	return lines
}

function describeReplacements(data: ProjectData): string[] {
	const { replacements, lastReplacement: last } = data
	if (!replacements) return ["Last replaced: this Kora Cloud doesn't say"]
	const lines: string[] = []
	if (last) {
		lines.push(`Last replaced: ${time(last.finishedAt ?? last.createdAt)}, with ${source(last)}`)
		if (last.replacedDataKeptUntil)
			lines.push(`  The data it replaced is kept until ${time(last.replacedDataKeptUntil)}`)
	} else if (replacements.length >= LISTED_REPLACEMENTS)
		lines.push(`Last replaced: not in the last ${replacements.length} attempts`)
	else lines.push('Last replaced: never')
	// Every one since, because a failed attempt can have gone as far as changing production.
	for (const entry of last ? replacements.slice(0, replacements.indexOf(last)) : replacements) {
		if (entry.status === 'failed') {
			lines.push(
				`${last ? 'A later' : 'An'} attempt failed at ${time(entry.finishedAt ?? entry.createdAt)}, with ${source(entry)}`,
			)
			if (entry.failure) lines.push(`  ${entry.failure}`)
		} else
			lines.push(`Being replaced now (${entry.status.replaceAll('_', ' ')}), with ${source(entry)}`)
	}
	return lines
}

function source(entry: ReplacementDetails): string {
	return `the ${entry.from.kind ?? 'backup or import'} of ${time(entry.from.createdAt)} (${entry.from.backupId})`
}

/** The newest verified copy of the data production has had since it was last replaced. */
function newestCount(data: ProjectData): BackupDetails | undefined {
	const replacedAt = data.lastReplacement?.finishedAt
	return data.backups.find(
		(backup) =>
			backup.status === 'verified' &&
			backup.database !== null &&
			backupKind(backup.trigger) === 'backup' &&
			(!replacedAt || Date.parse(backup.startedAt ?? backup.createdAt) > Date.parse(replacedAt)),
	)
}

const TRIGGERS: Readonly<Record<string, string>> = { schedule: 'automatic' }

function describeBackup(backup: BackupDetails): string[] {
	const held: string[] = []
	if (backup.database) held.push(rowsIn(backup.database), formatBytes(backup.database.bytes))
	if (backup.operations !== null) held.push(plural(backup.operations, 'operation'))
	if (backup.files)
		held.push(backup.files.included ? plural(backup.files.count, 'file') : 'files not included')
	if (backup.additionalDatabases.length > 0)
		held.push(plural(backup.additionalDatabases.length, 'extra database'))
	const lines = [
		`  ${time(backup.createdAt)}  ${(TRIGGERS[backup.trigger] ?? backup.trigger).padEnd(9)}  ${backup.status.padEnd(8)}  ${backup.id}`,
	]
	if (held.length > 0) lines.push(`    ${held.join(', ')}`)
	if (backup.failure) lines.push(`    ${backup.failure}`)
	return lines
}

function rowsIn(database: DatabaseTotals): string {
	return `${plural(database.tables, 'table')}, ${plural(database.rows, 'row')}`
}

function plural(count: number, noun: string): string {
	return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

/** "2026-12-23 09:14 UTC": the same words wherever it is read. */
function time(at: string): string {
	const date = new Date(at)
	return Number.isNaN(date.getTime())
		? at
		: `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}
