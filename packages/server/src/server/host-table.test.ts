import { describe, expect, test } from 'vitest'
import { createHostTable, isServableHostName } from './host-table'
import { InvalidServerConfigError } from './server-config-error'

describe('isServableHostName', () => {
	test.each(['a.example.com', 'shop-1.example.com', 'x.localhost', `${'a'.repeat(63)}.com`])(
		'%s can be served',
		(name) => {
			expect(isServableHostName(name)).toBe(true)
		},
	)

	test.each([
		'',
		'localhost',
		'A.example.com',
		'a.example.com.',
		'a..example.com',
		'.example.com',
		'-a.example.com',
		'a-.example.com',
		'a_b.example.com',
		'*.example.com',
		'a.example.com:443',
		'https://a.example.com',
		'user@a.example.com',
		'a%2eexample.com',
		'127.0.0.1',
		'127.1',
		'0x7f.0x1',
		'[::1]',
		'xn--exmple-cua.com',
		'shop.xn--p1ai',
		'müller.example.com',
		'a.example.com\u0000',
		'a example.com',
		`${'a'.repeat(64)}.com`,
		`${'a.'.repeat(130)}com`,
	])('%j cannot', (name) => {
		expect(isServableHostName(name)).toBe(false)
	})
})

describe('createHostTable', () => {
	test('a name is stored in lower case, and used once', () => {
		const group = (hosts: string[], option: string) => ({ option, hosts, target: option })
		expect(() =>
			createHostTable([group(['A.example.com'], 'one'), group(['a.EXAMPLE.com'], 'two')]),
		).toThrow(InvalidServerConfigError)
		expect(() => createHostTable([group(['*.example.com'], 'one')])).toThrow(/one\[0\]/)
	})
})
