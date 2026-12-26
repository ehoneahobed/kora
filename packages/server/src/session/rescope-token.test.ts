import { isPagingRulesKey, isProvisionalRulesKey } from '@korajs/sync/internal'
import { describe, expect, test } from 'vitest'
import type { MembershipInterval } from '../access/membership-index'
import {
	type RescopeProgress,
	decodeRescopeProgress,
	encodeRescopeProgress,
	rescopeDigest,
} from './rescope-token'

const progress: RescopeProgress = {
	digest: 'abc',
	rulesKey: '49e5e128ced705bebbcbfa2d481b3b05',
	base: 7,
	through: 90,
	full: true,
	forced: false,
	cursor: { collection: 'comments', recordId: 'ünï/c:1' },
}

const interval = (group: string, joinedSeq: number): MembershipInterval =>
	({
		group,
		source: 'membership',
		recordId: `m-${group}`,
		role: 'view',
		expiresAt: null,
		joinedSeq,
		roleSeq: joinedSeq,
		leftSeq: null,
	}) as MembershipInterval

const inputs = {
	rulesKey: 'k',
	viewKey: 'v',
	userId: 'bob',
	historyEpoch: null,
	log: null,
	schemaVersion: 1,
	order: ['documents', 'comments'],
	base: 0,
	through: 10,
	full: true,
	held: [],
	current: [interval('documents:a', 3), interval('documents:b', 4)],
}

describe('rescope progress', () => {
	test.each([progress.cursor, null, 'done' as const])('survives the round trip at %j', (cursor) => {
		const key = encodeRescopeProgress({ ...progress, cursor })
		expect(isProvisionalRulesKey(key)).toBe(true)
		expect(isPagingRulesKey(key)).toBe(cursor !== 'done')
		expect(decodeRescopeProgress(key)).toEqual({ ...progress, cursor })
	})

	test.each([
		null,
		'',
		'49e5e128ced705bebbcbfa2d481b3b05',
		'kora:partial:restart',
		'kora:partial:page:',
		'kora:partial:page:%%%',
		...[null, 1, [], { d: 'x' }, { d: 'x', k: 'y', b: -1, t: 0 }, { d: 'x', k: 'y', b: 0.5, t: 1 }],
		{ d: 'x', k: 'y', b: 0, t: 1, c: ['only one'] },
		{ d: 'x', k: 'y', b: 0, t: 1, c: 'text' },
	])('reads nothing from %j', (body) => {
		const key =
			body === null || typeof body === 'string'
				? body
				: `kora:partial:page:${Buffer.from(JSON.stringify(body)).toString('base64url')}`
		expect(decodeRescopeProgress(key)).toBeNull()
	})

	test('reads nothing from a key too long to be ours', () => {
		const cursor = { collection: 'c', recordId: 'x'.repeat(5_000) }
		expect(decodeRescopeProgress(encodeRescopeProgress({ ...progress, cursor }))).toBeNull()
	})
})

describe('the digest of a plan', () => {
	test('does not depend on the order memberships are read in', () => {
		expect(rescopeDigest({ ...inputs, current: [...inputs.current].reverse() })).toBe(
			rescopeDigest(inputs),
		)
	})

	test.each([
		{ rulesKey: 'other' },
		{ viewKey: 'other' },
		{ userId: 'cat' },
		{ historyEpoch: 'e' },
		{ log: 'another operation' },
		{ schemaVersion: 2 },
		{ order: ['comments', 'documents'] },
		{ base: 1 },
		{ through: 11 },
		{ full: false },
		{ held: [interval('documents:a', 3)] },
		{ current: [interval('documents:a', 3)] },
		{ current: [interval('documents:a', 9), interval('documents:b', 4)] },
	])('changes with %j', (change) => {
		expect(rescopeDigest({ ...inputs, ...change })).not.toBe(rescopeDigest(inputs))
	})
})
