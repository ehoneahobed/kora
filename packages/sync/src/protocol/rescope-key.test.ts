import { describe, expect, test } from 'vitest'
import {
	CATCHING_UP_RULES_KEY_PREFIX,
	PAGING_RULES_KEY_PREFIX,
	RESTART_RULES_KEY,
	isPagingRulesKey,
	isProvisionalRulesKey,
} from './rescope-key'

describe('rescope keys', () => {
	test.each([
		[`${PAGING_RULES_KEY_PREFIX}x`, true, true],
		[`${CATCHING_UP_RULES_KEY_PREFIX}x`, true, false],
		[RESTART_RULES_KEY, true, false],
		['49e5e128ced705bebbcbfa2d481b3b05', false, false],
		[null, false, false],
		[undefined, false, false],
	])('%s: provisional %s, paging %s', (key, provisional, paging) => {
		expect(isProvisionalRulesKey(key)).toBe(provisional)
		expect(isPagingRulesKey(key)).toBe(paging)
	})
})
