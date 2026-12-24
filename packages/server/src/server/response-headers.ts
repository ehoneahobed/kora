import type { ServerResponse } from 'node:http'
import { InvalidServerConfigError } from './server-config-error'

/**
 * Headers added to every HTTP answer of a server: name to value, or `null` to leave out one the
 * server adds by default.
 */
export type ResponseHeadersConfig = Readonly<Record<string, string | null>>

const FRAME_OPTIONS = 'X-Frame-Options'
const CONTENT_SECURITY_POLICY = 'Content-Security-Policy'
const DEFAULT_CONTENT_SECURITY_POLICY = "frame-ancestors 'self'"

/** Headers with one meaning for the connection, the body or its caching, and what sets them. */
const SERVER_OWNED: ReadonlyMap<string, string> = new Map([
	...[
		'connection',
		'content-encoding',
		'content-length',
		'content-range',
		'content-type',
		'date',
		'keep-alive',
		'trailer',
		'transfer-encoding',
		'upgrade',
	].map((name) => [name, 'the server describes each answer with it'] as const),
	...['cache-control', 'etag', 'expires', 'last-modified', 'vary'].map(
		(name) => [name, 'the server decides how each file and answer is cached'] as const,
	),
	...[
		'allow',
		'content-disposition',
		'location',
		'retry-after',
		'set-cookie',
		'www-authenticate',
	].map(
		(name) => [name, 'it belongs to a single answer: return it from an httpRoutes route'] as const,
	),
	['cross-origin-embedder-policy', 'use the crossOriginEmbedderPolicy option'],
	['cross-origin-opener-policy', 'cross-origin isolation, which local storage uses, needs it'],
])

/** The checked headers of one server. */
export interface ResponseHeaders {
	/** Put them on an answer, before anything else does: what the answer sets itself wins. */
	apply(res: ServerResponse): void
	/**
	 * Put an answer's own headers over ours, right before they are written. They replace ours of
	 * the same name, and what they say about framing is all that is said: a browser given
	 * `frame-ancestors` ignores `X-Frame-Options`, so one of ours would overrule the answer's
	 * other. An answer whose policy says nothing about framing keeps our framing rule.
	 */
	combine(res: ServerResponse, own: Readonly<Record<string, string>>): Record<string, string>
}

/**
 * Check the `responseHeaders` option and combine it with the defaults: a page may be framed by
 * its own origin only.
 *
 * @param option - The option's name, for the error
 * @throws {InvalidServerConfigError} For a name or value HTTP does not allow, a name given twice,
 *   or a header the server sets itself
 */
export function resolveResponseHeaders(
	configured: ResponseHeadersConfig | undefined,
	option = 'responseHeaders',
	creator: 'createProductionServer' | 'createSharedServer' = 'createProductionServer',
): ResponseHeaders {
	const refuse = (name: string, value: unknown, expected: string): never => {
		throw new InvalidServerConfigError(name, value, expected, creator)
	}
	const given: unknown = configured ?? {}
	const prototype = typeof given === 'object' && given !== null ? Object.getPrototypeOf(given) : 0
	if (prototype !== Object.prototype && prototype !== null) {
		refuse(option, given, 'an object of header names and values')
	}
	const own = new Map<string, readonly [name: string, value: string | null]>()
	for (const [name, value] of Object.entries(given as Record<string, unknown>)) {
		const at = `${option}[${JSON.stringify(name)}]`
		const key = name.toLowerCase()
		if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(key)) refuse(at, value, 'under a valid header name')
		if (own.has(key)) refuse(at, value, 'given once (header names ignore case)')
		const reason = key.startsWith('access-control-')
			? 'use the allowedOrigins option'
			: SERVER_OWNED.get(key)
		if (reason !== undefined) refuse(at, value, `left out: ${reason}`)
		if (
			value !== null &&
			(typeof value !== 'string' || !/^[\x21-\x7e]([\t\x20-\x7e]*[\x21-\x7e])?$/.test(value))
		) {
			refuse(at, value, 'null, or one line of printable ASCII without spaces around it')
		}
		own.set(key, [name, value as string | null])
	}

	const policy = own.get(CONTENT_SECURITY_POLICY.toLowerCase())
	const frameOptions = own.get(FRAME_OPTIONS.toLowerCase())
	const headers = new Map<string, string>()
	if (!frameOptions && !controlsFraming(policy?.[1])) headers.set(FRAME_OPTIONS, 'SAMEORIGIN')
	if (!frameOptions && !policy)
		headers.set(CONTENT_SECURITY_POLICY, DEFAULT_CONTENT_SECURITY_POLICY)
	for (const [name, value] of own.values()) {
		if (value !== null) headers.set(name, value)
	}
	const ownPolicy = [...headers].find(
		([name]) => name.toLowerCase() === 'content-security-policy',
	)?.[1]

	return {
		apply(res) {
			for (const [name, value] of headers) res.setHeader(name, value)
		},
		combine(res, answer) {
			const combined = { ...answer }
			const named = (name: string): string | undefined =>
				Object.keys(answer).find((key) => key.toLowerCase() === name.toLowerCase())
			const answerPolicyName = named(CONTENT_SECURITY_POLICY)
			const answerPolicy = answerPolicyName === undefined ? undefined : answer[answerPolicyName]
			const answersFrameOptions = named(FRAME_OPTIONS) !== undefined
			if (answersFrameOptions) {
				if (answerPolicyName === undefined) {
					const rest = withoutFraming(ownPolicy)
					if (rest === '') res.removeHeader(CONTENT_SECURITY_POLICY)
					else if (rest !== ownPolicy) res.setHeader(CONTENT_SECURITY_POLICY, rest)
				}
			} else if (controlsFraming(answerPolicy)) {
				res.removeHeader(FRAME_OPTIONS)
			} else if (answerPolicyName !== undefined && controlsFraming(ownPolicy)) {
				// As policies of their own: every policy of the header applies.
				combined[answerPolicyName] = [answerPolicy, ...framingOf(ownPolicy)].join(', ')
			}
			return combined
		},
	}
}

const FRAME_ANCESTORS = /^\s*frame-ancestors(\s|$)/i

/** A header holds policies separated by commas, each made of directives separated by semicolons. */
function directives(policy: string): string[][] {
	return policy.split(',').map((one) => one.split(';'))
}

/** The rules of a policy header on who may frame the page. */
function framingOf(policy: string | undefined): string[] {
	return directives(policy ?? '')
		.flat()
		.filter((directive) => FRAME_ANCESTORS.test(directive))
		.map((directive) => directive.trim())
}

/** A policy header without them. */
function withoutFraming(policy: string | undefined): string {
	return directives(policy ?? '')
		.map((one) =>
			one
				.filter((directive) => !FRAME_ANCESTORS.test(directive))
				.join(';')
				.trim(),
		)
		.filter((one) => one !== '')
		.join(', ')
}

/** Whether a policy says who may frame the page. */
function controlsFraming(policy: string | null | undefined): boolean {
	return typeof policy === 'string' && framingOf(policy).length > 0
}
