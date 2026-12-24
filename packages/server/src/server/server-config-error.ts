import { KoraError } from '@korajs/core'

/**
 * Thrown by `createProductionServer` and `createSharedServer` for an option they cannot use: the
 * message and `context.fix` say which option, what it was given, and what it accepts.
 */
export class InvalidServerConfigError extends KoraError {
	constructor(
		option: string,
		value: unknown,
		expected: string,
		creator: 'createProductionServer' | 'createSharedServer' = 'createProductionServer',
	) {
		super(
			`${creator}: ${option} must be ${expected}, got ${typeof value === 'string' ? JSON.stringify(value) : String(value)}.`,
			'INVALID_SERVER_CONFIG',
			{
				option,
				value,
				fix:
					creator === 'createSharedServer'
						? `Set ${option} to ${expected}.`
						: `Pass ${option} as ${expected}, or leave it out for the default.`,
			},
		)
		this.name = 'InvalidServerConfigError'
	}
}
