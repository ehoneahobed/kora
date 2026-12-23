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
	expect(
		flagsAfterSubcommand(['--confirm', 'deploy', '--platform=kora-cloud', 'rollback']),
	).toEqual(['deploy', 'rollback', '--confirm', '--platform=kora-cloud'])
	for (const untouched of [
		['deploy', '--prod', '--confirm'],
		['deploy', 'status', '--json'],
		['create', '--yes', 'status'],
		['--version'],
	])
		expect(flagsAfterSubcommand(untouched)).toEqual(untouched)
})

test('a value written after its flag stays with it, so "--confirm false" never becomes a yes', () => {
	const read = (...argv: string[]) => flagsAfterSubcommand(foldOptionValues(argv))
	expect(read('cloud', 'repo', 'disconnect', '--confirm', 'false')).toEqual([
		'cloud',
		'repo',
		'disconnect',
		'--confirm=false',
	])
	expect(read('cloud', 'repo', '--confirm', 'false', 'disconnect')).toEqual([
		'cloud',
		'repo',
		'disconnect',
		'--confirm=false',
	])
	// What follows the subcommand keeps its order.
	expect(read('cloud', 'repo', 'auto-deploy', '--confirm', 'off')).toEqual([
		'cloud',
		'repo',
		'auto-deploy',
		'--confirm',
		'off',
	])
	expect(read('deploy', '--platform', 'fly', 'rollback', 'dpl_1')).toEqual([
		'deploy',
		'rollback',
		'dpl_1',
		'--platform=fly',
	])
})
