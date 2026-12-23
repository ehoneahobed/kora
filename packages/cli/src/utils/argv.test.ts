import { expect, test } from 'vitest'
import { flagsAfterSubcommand, foldOptionValues } from './argv'

test('deploy options with a separate value are joined, so the value is never taken for a subcommand', () => {
	expect(
		foldOptionValues(['deploy', '--platform', 'kora-cloud', '--prod', '--app', 'my-app']),
	).toEqual(['deploy', '--platform=kora-cloud', '--prod', '--app=my-app'])
	expect(foldOptionValues(['deploy', 'status'])).toEqual(['deploy', 'status'])
	expect(foldOptionValues(['deploy', '--platform=fly', 'logs'])).toEqual([
		'deploy',
		'--platform=fly',
		'logs',
	])
	expect(foldOptionValues(['create', 'my-app', '--template', 'react-sync'])).toEqual([
		'create',
		'my-app',
		'--template',
		'react-sync',
	])
})

test('a flag before a subcommand reaches the subcommand, instead of being dropped', () => {
	expect(flagsAfterSubcommand(['deploy', '--json', 'status'])).toEqual([
		'deploy',
		'status',
		'--json',
	])
	expect(flagsAfterSubcommand(['cloud', '--confirm', 'repo', 'auto-deploy', 'off'])).toEqual([
		'cloud',
		'repo',
		'auto-deploy',
		'off',
		'--confirm',
	])
	for (const untouched of [
		['deploy', '--prod', '--confirm'],
		['deploy', 'status', '--json'],
		['create', '--yes', 'status'],
		['--version'],
	])
		expect(flagsAfterSubcommand(untouched)).toEqual(untouched)
})
