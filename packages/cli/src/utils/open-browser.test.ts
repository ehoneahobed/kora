import { expect, test } from 'vitest'
import { browserCommand } from './open-browser'

test('only web pages are opened', () => {
	expect(browserCommand('https://a.example/x?y=1', 'darwin')).toEqual([
		'open',
		['https://a.example/x?y=1'],
	])
	expect(browserCommand('file:///etc/passwd', 'darwin')).toBeNull()
	expect(browserCommand('not an address', 'linux')).toBeNull()
})

test('on Windows an address the command shell would read as more than an address is not opened', () => {
	expect(browserCommand('https://a.example/x?y=1', 'win32')?.[0]).toBe('cmd')
	expect(browserCommand('https://a.example/x&calc', 'win32')).toBeNull()
	expect(browserCommand('https://a.example/%PATH%', 'win32')).toBeNull()
	expect(browserCommand('https://a.example/x?p=prj%2F1', 'win32')).not.toBeNull()
})
