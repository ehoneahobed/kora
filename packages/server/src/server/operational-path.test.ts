import { describe, expect, test } from 'vitest'
import { isOperationalPath, targetsOperational } from './operational-path'

describe('isOperationalPath', () => {
	test.each([
		'/__kora',
		'/__kora/',
		'/__kora/status',
		'/__kora/backup/export',
		'//__kora/status',
		'/__kora//status',
		'/./__kora/status',
		'/assets/../__kora/status',
		'/%5f%5fkora/status',
		'/%255F_kora/status',
		'/__kora%2Fstatus',
		'/__kora%252fstatus',
		'/%2e%2e/__kora',
		'\\__kora\\status',
		'/%5C__kora',
		'/__KORA/Status',
		'/%5f_kora/%zz',
		'/%5F_kora/status%ff',
		'/%5f_kora/%',
		'/%255f_kora/%zz',
		'/%zz/../%5f_kora',
	])('%s is operational', (path) => {
		expect(isOperationalPath(path)).toBe(true)
	})

	test.each([
		'/',
		'/__korax',
		'/__kor',
		'/app/__kora',
		'/__kora/../app',
		'/kora-sync',
		'/%',
		'/%E0%A4%A',
		'/%5f_kora%ff/status',
		'/%zz/%5f_kora',
		'/caf%C3%A9',
	])('%s is not', (path) => {
		expect(isOperationalPath(path)).toBe(false)
	})

	test('reads the target as sent beside the parsed path, and never its query', () => {
		expect(targetsOperational('//__kora/status', '/status')).toBe(true)
		expect(targetsOperational('/app?next=/__kora', '/app')).toBe(false)
		expect(targetsOperational(undefined, '/app')).toBe(false)
	})

	test('a target that does not parse as a URL is still read', () => {
		expect(targetsOperational('http://[/__kora/status', null)).toBe(true)
		expect(targetsOperational('//[/../__kora', null)).toBe(true)
		expect(targetsOperational('http://[/app', null)).toBe(false)
	})
})
