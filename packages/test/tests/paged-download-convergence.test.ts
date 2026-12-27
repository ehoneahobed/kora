/**
 * Full downloads in pages, against everything that can happen meanwhile: random histories of
 * writes, deletes, moves between groups, grants, revokes, role changes, rule deploys, cut
 * connections, server restarts and a server put back from an older copy, with real devices. At the end every device must hold exactly
 * what the rules let its user read, whatever it went through, and on the way it must never call
 * itself complete too early, never be sent a page with a record it may not read, and never lose
 * a write of its own without saying so.
 *
 * A failure prints its seed. `KORA_CONVERGENCE_SEED=<n>` replays one history,
 * `KORA_CONVERGENCE_RUNS=<n>` runs more, and `KORA_CONVERGENCE_CLIENT=<repo>` takes the devices
 * from another built checkout (a released version), to test it against this server.
 * `KORA_CONVERGENCE_STORE=sqlite|postgres` picks the server's store (Postgres: KORA_PG_TEST_URL).
 */
import type { KoraSyncServer } from '@korajs/server'
import { describe, expect, test } from 'vitest'
import {
	CLIENT_FROM,
	type ClientPackages,
	Device,
	FileStore,
	ROLES,
	type Row,
	STORE,
	World,
	clientPackages,
	openStore,
	random,
	turn,
	until,
} from './fixtures/paged-world'

const RUNS = Number(process.env.KORA_CONVERGENCE_RUNS ?? 40)
const FIRST_SEED = Number(process.env.KORA_CONVERGENCE_SEED ?? 1)
const ONE_SEED =
	process.env.KORA_CONVERGENCE_SEED !== undefined && !process.env.KORA_CONVERGENCE_RUNS

/** Everything the app sees of a record. When it was last touched is each device's own. */
const comparable = (rows: Row[]): string[] =>
	rows
		.map(({ id, updatedAt: _, _deleted, _updated_at, _created_at, createdAt, ...fields }) => {
			const values = Object.entries(fields)
				.filter(([, value]) => value !== null && value !== undefined)
				.sort(([a], [b]) => (a < b ? -1 : 1))
			return `${id} ${JSON.stringify([Number(createdAt ?? _created_at), ...values])}`
		})
		.sort()

async function runHistory(seed: number, client: ClientPackages): Promise<World> {
	const next = random(seed)
	const int = (n: number): number => Math.floor(next() * n)
	const pick = <T>(list: readonly T[]): T | undefined => list[int(list.length)]
	const related = seed % 4 !== 0
	const file = seed % 3 === 0 && STORE !== 'postgres' ? new FileStore() : null
	const world = new World(
		client,
		file ? file.open() : await openStore(),
		{ deliveryBatchBytes: 700 + int(6_000), batchSize: 2 + int(40) },
		related,
		file,
	)
	const log: string[] = []
	const users = ['bob', 'cat']
	const own: { device: Device; collection: string; id: string }[] = []
	/** Own records their user could read at some time: like any other, they go when that ends. */
	const wasReadable = new Set<string>()
	try {
		await world.store.setSchema(world.schema)
		let made = 0
		/** Between taking the copy and putting it back: what is written now, the server forgets. */
		let copied = false
		const lost = new Set<string>()
		/**
		 * Records a released device deleted. It shows one again, outside its view, when the server
		 * refuses the delete because its user lost the group: only an updated client hides it.
		 */
		const backAgain = new Set<string>()
		let rulesChanged = false
		const text = (): string => `${++made}-${'x'.repeat(int(300))}`
		const apply = async (
			type: 'insert' | 'update' | 'delete',
			collection: string,
			recordId: string,
			data?: Record<string, unknown>,
		): Promise<void> => {
			if (copied) lost.add(`${collection}/${recordId}`)
			await world.server
				.getKoraContext()
				.apply({ type, collection, recordId, ...(data ? { data } : {}) })
		}
		const documents = ['d1', 'd2', 'd3', 'd4']
		/** Ids in no order, so that a record may come before or after the one it names. */
		const newId = (kind: string): string => `${kind}${int(1_000_000)}-${++made}`
		/** A kind, perhaps part of another new one. */
		const newKind = async (): Promise<string> => {
			const partOf = next() < 0.4 ? { partOf: await newKind() } : {}
			const id = newId('k')
			await apply('insert', 'kinds', id, { name: text(), ...partOf })
			return id
		}
		const newLabel = async (): Promise<string> => {
			const kind = next() < 0.4 ? { kindId: await newKind() } : {}
			const id = newId('l')
			await apply('insert', 'labels', id, { name: text(), ...kind })
			return id
		}
		const isComment = ({ collection }: { collection: string }): boolean => collection === 'comments'
		/** A new label or one that others name already. */
		const someLabel = async (): Promise<string> =>
			(next() < 0.5 ? pick(await world.rows('labels'))?.id : undefined) ?? (await newLabel())
		const newComment = async (documentId: string): Promise<void> => {
			const names: Record<string, string> = {}
			if (related && next() < 0.5) {
				// Mostly of the same document; one of another may not be readable to who reads this.
				const all = await world.rows('comments')
				const same = all.filter((row) => row.documentId === documentId)
				const other = pick(next() < 0.7 ? same : all) ?? pick(gone.filter(isComment))
				if (other) names.replyTo = other.id
			}
			if (related && next() < 0.4) names.labelId = await someLabel()
			if (related && next() < 0.2) names.kindId = await newKind()
			await apply('insert', 'comments', newId('c'), { documentId, body: text(), ...names })
		}
		/** Records that were deleted, to be restored later. */
		const gone: { collection: string; id: string }[] = []
		const remove = async (collection: string, id: string): Promise<void> => {
			gone.push({ collection, id })
			await apply('delete', collection, id)
		}
		const group = (id: string): ['documents', string] => ['documents', id]
		for (const id of documents) {
			await apply('insert', 'documents', id, { title: text(), ownerId: 'ann' })
			for (let i = int(14); i > 0; i--) {
				await newComment(id)
			}
			for (let i = int(5); i > 0; i--) {
				await apply('insert', 'drafts', `s${++made}`, { documentId: id, body: text() })
			}
		}
		for (const user of users) {
			for (const id of documents) {
				if (next() < 0.5) {
					await world.server.access.grant({
						userId: user,
						group: group(id),
						role: pick(ROLES) ?? 'view',
					})
				}
			}
		}
		for (const [index, user] of ['bob', 'bob', 'cat'].entries()) {
			const device = new Device(world, user, `${user}-${index}`)
			await device.open()
			world.devices.push(device)
		}
		// One device of each user is there all the time: what the others hold is compared with it.
		const present: Device[] = []
		for (const user of users) {
			const device = new Device(world, user, `${user}-present`)
			await device.open()
			world.devices.push(device)
			present.push(device)
		}
		const comeAndGo = world.devices.filter((device) => !present.includes(device))

		/**
		 * An app writes on `device`: into a document it shows, or one it was only told of (its
		 * user joined and the device has not heard), or it edits or deletes a record it shows.
		 */
		const writeOwn = async (device: Device, chance: () => number): Promise<void> => {
			const any = <T>(list: readonly T[]): T | undefined => list[Math.floor(chance() * list.length)]
			const comments = device.store.collection('comments')
			const dice = chance()
			const shown = dice < 0.4 ? any(await device.rows('comments')) : undefined
			// What is written while the server is a copy's past may be forgotten with it.
			if (shown && copied) lost.add(`comments/${shown.id}`)
			try {
				if (shown && dice < 0.3) {
					log.push(`${device.name} edits ${shown.id}`)
					await comments.update(shown.id, { body: `${++made}-own` })
				} else if (shown) {
					log.push(`${device.name} deletes ${shown.id}`)
					gone.push({ collection: 'comments', id: shown.id })
					if (CLIENT_FROM) backAgain.add(shown.id)
					await comments.delete(shown.id)
				} else {
					const joined = (await world.readable(device.user)).documents ?? []
					const documentId = any([...(await device.rows('documents')), ...joined])?.id
					if (!documentId) return
					log.push(`${device.name} writes a comment in ${documentId}`)
					const answered =
						related && chance() < 0.4 ? any(await device.rows('comments')) : undefined
					const row = (await comments.insert({
						documentId,
						body: `${++made}-own-${'x'.repeat(Math.floor(chance() * 300))}`,
						...(answered ? { replyTo: answered.id } : {}),
					})) as Row
					own.push({ device, collection: 'comments', id: row.id })
				}
			} catch (error) {
				// Hidden meanwhile, or a document whose row this device does not have yet.
				if (!/FOREIGN KEY|not found/i.test(String(error))) throw error
			}
		}
		// Some of it at the worst moment: while the device is about to hide what it lost.
		const chance = random(seed + 0x5eed)
		for (const device of world.devices) {
			const store = device.store as unknown as Record<
				string,
				(...args: unknown[]) => Promise<unknown>
			>
			for (const hide of ['applyCollectionNarrowing', 'applyScopeRetraction']) {
				const original = store[hide]
				store[hide] = async (...args) => {
					if (args[0] === 'comments' && chance() < 0.3) await writeOwn(device, chance)
					return original?.apply(device.store, args)
				}
			}
		}

		const step = async (): Promise<void> => {
			const document = pick(documents) ?? 'd1'
			const user = pick(users) ?? 'bob'
			const device = pick(comeAndGo) as Device
			const dice = next()
			if (dice < 0.3) {
				const cut = next() < 0.75 ? 1 + int(12) : Number.POSITIVE_INFINITY
				// Some lines die just before the device hears that its writes were stored.
				const unanswered = next() < 0.2
				device.carries = (message) => {
					if (!unanswered || message.type !== 'acknowledgment') return true
					device.carries = () => true
					return false
				}
				log.push(
					`${device.name} connects, cut after ${cut}${unanswered ? ' or before an answer' : ''}`,
				)
				await device.connect(cut)
			} else if (dice < 0.36) {
				log.push(`${device.name} disconnects`)
				await device.disconnect()
			} else if (dice < 0.46) {
				const role = pick(ROLES) ?? 'view'
				log.push(`grant ${user} ${role} on ${document}`)
				await world.server.access.grant({ userId: user, group: group(document), role })
			} else if (dice < 0.55) {
				log.push(`revoke ${user} on ${document}`)
				await world.server.access.revoke({ userId: user, group: group(document) })
			} else if (dice < 0.65) {
				log.push(`new comment in ${document}`)
				await newComment(document)
			} else if (dice < 0.86) {
				const collection =
					pick(['comments', 'comments', 'comments', 'drafts', 'labels', 'kinds']) ?? 'comments'
				const row = pick(await world.rows(collection))
				if (!row) return
				if (dice < 0.72 || (dice < 0.77 && !('documentId' in row))) {
					const names: Record<string, string> = {}
					if (related && collection === 'comments' && next() < 0.5) {
						names.labelId = await someLabel()
						// Perhaps itself, or one that answers this one.
						const other = pick(await world.rows('comments')) ?? pick(gone.filter(isComment))
						if (other) names.replyTo = other.id
					}
					log.push(`edit ${row.id} ${Object.values(names).join(' ')}`)
					const field = collection === 'comments' || collection === 'drafts' ? 'body' : 'name'
					await apply('update', collection, row.id, { [field]: text(), ...names })
				} else if (dice < 0.77) {
					log.push(`move ${row.id} to ${document}`)
					await apply('update', collection, row.id, { documentId: document })
				} else if (dice < 0.82) {
					log.push(`delete ${row.id}`)
					await remove(collection, row.id)
				} else {
					const back = pick(gone)
					if (!back) return
					const isGone = (await world.rows(back.collection)).every(({ id }) => id !== back.id)
					const operations = await world.store.getRecordOperations(back.collection, back.id)
					// A server put back from a copy may never have heard of it.
					if (!isGone || !operations.some((op) => op.type === 'insert')) return
					log.push(`restore ${back.id}`)
					const move = 'c' === back.id[0] && next() < 0.3 ? { documentId: document } : {}
					await apply('update', back.collection, back.id, {
						[back.collection === 'comments' || back.collection === 'drafts' ? 'body' : 'name']:
							text(),
						...move,
					})
				}
			} else if (dice < 0.88) {
				const role = next() < 0.5 ? 'view' : 'edit'
				log.push(`server restarts, comments need ${role}`)
				rulesChanged = true
				await world.restart(role)
			} else if (dice < 0.9) {
				log.push('server restarts')
				await world.restart()
			} else if (dice < 0.92) {
				const exists = (await world.rows('documents')).some((row) => row.id === document)
				log.push(`${exists ? 'delete' : 'restore'} ${document}`)
				await apply(
					exists ? 'delete' : 'update',
					'documents',
					document,
					exists ? undefined : { title: text() },
				)
			} else {
				await writeOwn(next() < 0.7 ? device : (pick(present) ?? device), next)
			}
		}
		const copyAt = file ? 2 + int(10) : -1
		const putBackAt = file ? copyAt + 1 + int(10) : -1
		for (let i = 0; i < 24; i++) {
			if (i === copyAt) {
				log.push('a copy of the server is kept')
				await world.stopAnd('keepCopy')
				copied = true
			}
			if (i === putBackAt) {
				log.push('the server is put back from the copy')
				for (const device of world.devices) await device.disconnect()
				const before = await world.store.getOperationsAfterDelivery(0, 1_000_000)
				await world.stopAnd('putBack')
				copied = false
				// Also what was written before the copy and reached the server after it.
				const after = await world.store.getOperationsAfterDelivery(0, 1_000_000)
				const kept = new Set(after.map(({ operation }) => operation.id))
				for (const { operation } of before) {
					if (!kept.has(operation.id)) lost.add(`${operation.collection}/${operation.recordId}`)
				}
				// Nor does it know what devices wrote after the copy. They send it again, and it
				// may refuse it by now; that it is not lost for its writer is checked below.
				for (const { collection, id } of own) {
					const known = await world.store.getRecordOperations(collection, id)
					if (known.length === 0) lost.add(`${collection}/${id}`)
				}
			}
			for (const device of present) if (!device.connected()) await device.connect()
			await step()
			for (let wait = int(6); wait > 0; wait--) await turn()
			for (const user of own.length > 0 ? users : []) {
				for (const { id } of (await world.readable(user)).comments ?? []) {
					wasReadable.add(`${user}/${id}`)
				}
			}
			for (const device of world.devices) {
				const partial = async (): Promise<string | null> => {
					const key = await device.store.loadAccessRulesKey()
					return device.status === 'synced' && key?.startsWith('kora:partial:') ? key : null
				}
				// While it hides records a connected device withholds its key: for a moment only.
				let key = CLIENT_FROM ? null : await partial()
				for (
					const by = Date.now() + 1_000;
					key !== null && Date.now() < by;
					key = await partial()
				) {
					await new Promise((resolve) => setTimeout(resolve, 5))
				}
				if (key !== null) world.faults.push(`${device.name} said synced with key ${key}`)
			}
		}

		// Everyone comes back and stays.
		await Promise.all(world.devices.map((device) => device.catchUp()))
		/** After a change of rules: the comments in documents `user` is in, readable now or not. */
		const inItsGroup = async (user: string): Promise<Set<string>> => {
			if (!rulesChanged) return new Set()
			const shown = new Set((await world.readable(user)).documents?.map((row) => row.id))
			const comments = await world.rows('comments')
			return new Set(
				comments.filter((row) => shown.has(String(row.documentId))).map(({ id }) => id),
			)
		}
		const settled = async (): Promise<string[]> => {
			const wrong: string[] = []
			for (const device of world.devices) {
				const may = await world.readable(device.user)
				const mayStay = await inItsGroup(device.user)
				for (const [collection, rows] of Object.entries(may)) {
					const expected = comparable(rows)
					const got = comparable(await device.rows(collection))
					// The server forgot these writes, and a device that saw them has not.
					const forgotten = (row: string): boolean =>
						lost.has(`${collection}/${row.slice(0, row.indexOf(' '))}`)
					const missing = expected.filter((row) => !got.includes(row) && !forgotten(row))
					// A record the device made itself in a place it may write to but not read from
					// is its own data, and stays. So may one it could read under earlier rules only: the
					// server judges by the rules of today, and its user is still in the group.
					const mine = own
						.filter(
							(made) =>
								made.device === device &&
								(!wasReadable.has(`${device.user}/${made.id}`) || mayStay.has(made.id)),
						)
						.map((made) => made.id)
					const extra = got.filter(
						(row) =>
							!expected.includes(row) &&
							!forgotten(row) &&
							!backAgain.has(row.slice(0, row.indexOf(' '))) &&
							!mine.some((id) => row.startsWith(`${id} `)),
					)
					if (missing.length + extra.length > 0) {
						wrong.push(
							`${device.name} ${collection}: missing [${missing.map((r) => r.slice(0, 160)).join('; ')}] extra [${extra.map((r) => r.slice(0, 160)).join('; ')}]`,
						)
					}
				}
			}
			return wrong
		}
		// A device's last writes reach the others through the running server.
		let wrong = await settled()
		for (const deadline = Date.now() + 5_000; wrong.length > 0 && Date.now() < deadline; ) {
			await new Promise((resolve) => setTimeout(resolve, 20))
			await Promise.all(world.devices.map((device) => device.catchUp()))
			wrong = await settled()
		}
		for (const { device, collection, id } of own) {
			const gotIt = async (): Promise<boolean> =>
				device.refused.size > 0 ||
				(await world.store.getRecordOperations(collection, id)).length > 0
			// One made during the last batch is still on its way.
			for (const by = Date.now() + 5_000; !(await gotIt()) && Date.now() < by; ) {
				await new Promise((resolve) => setTimeout(resolve, 20))
			}
			if (!(await gotIt())) {
				wrong.push(`${device.name} lost its own ${collection}/${id}`)
			}
		}
		for (const device of world.devices) {
			const key = await device.store.loadAccessRulesKey()
			if (key !== null && !/^[0-9a-f]{32}$/.test(key)) wrong.push(`${device.name} ends with ${key}`)
		}
		// The same as the device that was there all along, whatever either was told on the way.
		for (const reference of present) {
			for (const device of comeAndGo.filter(({ user }) => user === reference.user)) {
				const mayStay = await inItsGroup(device.user)
				for (const collection of ['documents', 'comments', 'drafts', 'labels', 'kinds']) {
					const mine = new Set(
						own
							.filter(({ id }) => !wasReadable.has(`${device.user}/${id}`) || mayStay.has(id))
							.map(({ id }) => id),
					)
					const held = async (from: Device): Promise<string[]> =>
						comparable(await from.rows(collection)).filter((row) => {
							const id = row.slice(0, row.indexOf(' '))
							return !mine.has(id) && !backAgain.has(id) && !lost.has(`${collection}/${id}`)
						})
					const [there, here] = [await held(reference), await held(device)]
					const differs = there
						.filter((row) => !here.includes(row))
						.concat(here.filter((row) => !there.includes(row)))
					if (differs.length > 0) {
						wrong.push(
							`${device.name} differs from ${reference.name}: ${differs[0]?.slice(0, 160)}`,
						)
					}
				}
			}
		}
		const problems = [...world.faults, ...wrong]
		if (problems.length > 0) throw new Error(problems.join('\n'))
		return world
	} catch (error) {
		console.error(
			`Seed ${seed} failed (KORA_CONVERGENCE_SEED=${seed}). ${JSON.stringify(world.settings)}\n${log.join('\n')}`,
		)
		throw error
	} finally {
		await world.close()
	}
}

describe('paged downloads converge', () => {
	test(
		`${ONE_SEED ? 1 : RUNS} random histories from seed ${FIRST_SEED}`,
		async () => {
			const client = await clientPackages()
			let pages = 0
			const failed: string[] = []
			for (let seed = FIRST_SEED; seed < FIRST_SEED + (ONE_SEED ? 1 : RUNS); seed++) {
				try {
					pages += (await runHistory(seed, client)).pages
				} catch (error) {
					failed.push(
						`${seed}: ${error instanceof Error ? error.message.slice(0, 600) : String(error)}`,
					)
					if (failed.length >= 5) break
				}
			}
			expect(failed).toEqual([])
			// The histories must actually exercise what this test is for.
			if (!ONE_SEED) expect(pages).toBeGreaterThan(RUNS)
			if (RUNS > 100) console.info(`${RUNS} histories, ${pages} pages`)
		},
		Math.max(120_000, RUNS * 5_000),
	)
})

describe('a download whose records name each other', () => {
	/** A document of bob's or of ann's with labels and comments, in pages of a few records. */
	async function world(owner: string): Promise<{
		world: World
		apply: (
			type: 'insert' | 'delete',
			name: string,
			data?: Record<string, unknown>,
		) => Promise<void>
		join: () => Promise<Device>
	}> {
		const made = new World(
			await clientPackages(),
			await openStore(),
			{ deliveryBatchBytes: 1_500, batchSize: 50 },
			true,
		)
		await made.store.setSchema(made.schema)
		const apply = async (
			type: 'insert' | 'delete',
			name: string,
			data?: Record<string, unknown>,
		): Promise<void> => {
			const [collection = '', recordId = ''] = name.split('/')
			await made.server
				.getKoraContext()
				.apply({ type, collection, recordId, ...(data ? { data } : {}) })
		}
		await apply('insert', 'documents/d1', { title: 'one', ownerId: owner })
		return {
			world: made,
			apply,
			join: async () => {
				const device = new Device(made, 'bob', `bob-${made.devices.length}`)
				await device.open()
				made.devices.push(device)
				await device.catchUp()
				return device
			},
		}
	}
	const comment = (data: Record<string, unknown> = {}): Record<string, unknown> => ({
		documentId: 'd1',
		body: 'x'.repeat(200),
		...data,
	})
	const ids = async (device: Device): Promise<string[]> =>
		(await device.rows('comments')).map((row) => row.id).sort()

	test('a chain longer than a page, stored last parent first', async () => {
		const { world: made, apply, join } = await world('bob')
		// c30 is the first of the chain and the last in the store's order.
		for (let i = 30; i > 9; i--) {
			await apply('insert', `comments/c${i}`, comment(i < 30 ? { replyTo: `c${i + 1}` } : {}))
		}
		const device = await join()
		expect(await ids(device)).toHaveLength(21)
		expect(made.pages).toBeGreaterThan(5)
		await made.close()
	}, 60_000)

	test('a parent without access rules goes ahead of the pages', async () => {
		const { world: made, apply, join } = await world('ann')
		for (let i = 10; i < 30; i++) {
			await apply('insert', `labels/l${i}`, { name: 'a label' })
			await apply('insert', `comments/c${i}`, comment({ labelId: `l${i}` }))
		}
		await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
		const device = await join()
		expect(await ids(device)).toHaveLength(20)
		await made.close()
	}, 60_000)

	/** Bob's comments in ann's document, each naming parents of another sort. */
	const parents = {
		'without access rules': { labelId: 'l1' },
		'whose rules admit everyone': { kindId: 'k1' },
		'in a chain through both': { labelId: 'l3' },
	}
	async function writeFamily(server: KoraSyncServer): Promise<void> {
		const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
			server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
		// So many that the parents do not come with the batch the record is in.
		for (let i = 0; i < 20; i++) await insert('kinds', `other${i}`, { name: 'other' })
		await insert('labels', 'l1', { name: 'plain' })
		await insert('kinds', 'k1', { name: 'plain' })
		await insert('kinds', 'k2', { name: 'top' })
		await insert('kinds', 'k3', { name: 'middle', partOf: 'k2' })
		await insert('labels', 'l3', { name: 'end', kindId: 'k3' })
	}
	async function expectFamily(device: Device, child: string): Promise<void> {
		expect(await ids(device)).toEqual([child])
		expect((await device.rows('labels')).map((row) => row.id).sort()).toEqual(['l1', 'l3'])
		const kinds = (await device.rows('kinds')).map((row) => row.id)
		expect(kinds.filter((id) => id.startsWith('k')).sort()).toEqual(['k1', 'k2', 'k3'])
		expect(kinds.filter((id) => id.startsWith('other'))).toHaveLength(20)
	}

	for (const [what, names] of Object.entries(parents)) {
		// The join lies early in the log, the record and the parents it names late. A device that
		// reads the log again from the start gets the record at the join, as it is now.
		test(`a server put back from a copy: a parent ${what}`, async () => {
			const file = new FileStore()
			const made = new World(
				await clientPackages(),
				file.open(),
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 5 },
				true,
				file,
			)
			await made.store.setSchema(made.schema)
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			// The join is not the first thing in the log: the device stops at a place above 0.
			for (let i = 0; i < 12; i++) await insert('kinds', `early${i}`, { name: 'early' })
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			await made.stopAnd('keepCopy')
			// The device gets past the copy, so that it has to start over after it is put back.
			await insert('documents', 'd2', { title: 'forgotten', ownerId: 'ann' })
			await device.catchUp()
			await made.stopAnd('putBack')

			await writeFamily(made.server)
			await insert('comments', 'child', comment(names))
			await device.catchUp()
			await expectFamily(device, 'child')
			await made.close()
		}, 60_000)

		test(`a join in the middle of the stream: a parent ${what}`, async () => {
			const made = new World(
				await clientPackages(),
				await openStore(),
				// Long enough between two looks for all of it to be there at the next one.
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 1, deliveryPollIntervalMs: 1_000 },
				true,
			)
			await made.store.setSchema(made.schema)
			const other = made.another()
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				other.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			await other.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
			await writeFamily(other)
			await insert('comments', 'child', comment(names))
			for (const end = Date.now() + 10_000; Date.now() < end; ) {
				if ((await device.rows('labels')).length === 2 && (await ids(device)).length === 1) break
				await new Promise((resolve) => setTimeout(resolve, 20))
			}
			await expectFamily(device, 'child')
			await other.stop()
			await made.close()
		}, 60_000)
	}

	for (const cut of [false, true]) {
		// It was bob's only group, and nothing in the log that was put back says he was ever in it.
		test(`a server put back from before the only join${cut ? ', and a device cut off at once' : ''}`, async () => {
			const file = new FileStore()
			const made = new World(
				await clientPackages(),
				file.open(),
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 5 },
				true,
				file,
			)
			await made.store.setSchema(made.schema)
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			await insert('comments', 'c1', comment())
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			await made.stopAnd('keepCopy')
			await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])

			await made.stopAnd('putBack')
			// Written on past the place the device was at, so that only its anchor tells.
			for (let i = 0; i < 20; i++) await insert('kinds', `k${i}`, { name: 'later' })
			if (cut) {
				await device.connect(0)
				await until(() => !device.connected(), 'the line to be cut')
			}
			await device.catchUp()
			expect(await ids(device)).toEqual([])
			expect(await device.rows('documents')).toEqual([])
			await made.close()
		}, 60_000)
	}

	test('a server put back to a place where the user had a group, and a device cut off past it', async () => {
		const file = new FileStore()
		const made = new World(
			await clientPackages(),
			file.open(),
			{ deliveryBatchBytes: 1024 * 1024, batchSize: 5 },
			true,
			file,
		)
		await made.store.setSchema(made.schema)
		const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
			made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
		const membership = { userId: 'bob', group: ['documents', 'd1'] as ['documents', string] }
		await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
		await insert('comments', 'c1', comment())
		await made.server.access.grant({ ...membership, role: 'view' })
		for (let i = 0; i < 20; i++) await insert('labels', `l${i}`, { name: 'later' })
		await made.stopAnd('keepCopy')
		await made.server.access.revoke(membership)
		const device = new Device(made, 'bob', 'bob')
		await device.open()
		made.devices.push(device)
		// It gets as far as a place where bob was in the group, and was told he is not.
		device.hears = 1
		await device.connect()
		await until(() => device.watermark > 0, 'the first batch to be stored')
		await made.stopAnd('putBack')
		device.hears = Number.POSITIVE_INFINITY
		await device.catchUp()
		expect(await ids(device)).toEqual(['c1'])
		await made.close()
	}, 60_000)

	test('the same, with a group it had all along, and rules that did not change', async () => {
		const file = new FileStore()
		const made = new World(
			await clientPackages(),
			file.open(),
			{ deliveryBatchBytes: 1024 * 1024, batchSize: 5 },
			true,
			file,
		)
		await made.store.setSchema(made.schema)
		const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
			made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
		const membership = { userId: 'bob', group: ['documents', 'd1'] as ['documents', string] }
		await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
		await insert('comments', 'c1', comment())
		await made.server.access.grant({ ...membership, role: 'view' })
		const device = new Device(made, 'bob', 'bob')
		await device.open()
		made.devices.push(device)
		await device.catchUp()
		expect(await ids(device)).toEqual(['c1'])
		const place = device.watermark
		await device.disconnect()
		for (let i = 0; i < 20; i++) await insert('labels', `l${i}`, { name: 'later' })
		await made.stopAnd('keepCopy')
		await made.server.access.revoke(membership)
		// It is told that he left, and gets part of what came before that.
		device.hears = 1
		await device.connect()
		await until(() => device.watermark > place, 'the first batch to be stored')
		expect(await ids(device)).toEqual([])
		await made.stopAnd('putBack')
		device.hears = Number.POSITIVE_INFINITY
		await device.catchUp()
		expect(await ids(device)).toEqual(['c1'])
		await made.close()
	}, 60_000)

	// Released clients keep the old rules key while they hide.
	test.skipIf(CLIENT_FROM !== undefined)(
		'a server put back from before a removal, and a line cut while a connected device hides',
		async () => {
			const file = new FileStore()
			const made = new World(
				await clientPackages(),
				file.open(),
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 50 },
				true,
				file,
			)
			await made.store.setSchema(made.schema)
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			const membership = { userId: 'bob', group: ['documents', 'd1'] as ['documents', string] }
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			await insert('comments', 'c1', comment())
			await made.server.access.grant({ ...membership, role: 'view' })
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			await made.stopAnd('keepCopy')
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])
			const store = device.store as unknown as Record<
				string,
				(...args: unknown[]) => Promise<unknown>
			>
			const narrow = store.applyCollectionNarrowing as (...args: unknown[]) => Promise<unknown>
			let cut: Promise<void> | null = null
			store.applyCollectionNarrowing = async (...args) => {
				const hidden = await narrow.apply(device.store, args)
				if (cut === null && args[0] === 'comments') {
					cut = device.disconnect()
					await new Promise((resolve) => setTimeout(resolve, 100))
				}
				return hidden
			}
			await made.server.access.revoke(membership)
			await until(() => cut !== null, 'the comments to be hidden')
			await cut
			expect(await ids(device)).toEqual([])
			await made.stopAnd('putBack')
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])
			await made.close()
		},
		60_000,
	)

	// Released clients save the proof of which log they follow after the batch, not with it.
	test.skipIf(CLIENT_FROM !== undefined)(
		'a server put back from before a removal, and an app that died right after storing it',
		async () => {
			const file = new FileStore()
			const made = new World(
				await clientPackages(),
				file.open(),
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 50 },
				true,
				file,
			)
			await made.store.setSchema(made.schema)
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			const membership = { userId: 'bob', group: ['documents', 'd1'] as ['documents', string] }
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			await insert('comments', 'c1', comment())
			await made.server.access.grant({ ...membership, role: 'view' })
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])
			await made.stopAnd('keepCopy')
			await made.server.access.revoke(membership)
			device.diesAfterCommit = true
			await device.catchUp()
			expect(await ids(device)).toEqual([])
			await made.stopAnd('putBack')
			device.diesAfterCommit = false

			// The removal never happened there, and the log goes on past the device's place.
			for (let i = 0; i < 20; i++) await insert('kinds', `k${i}`, { name: 'later' })
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])
			await made.close()
		},
		60_000,
	)
})
