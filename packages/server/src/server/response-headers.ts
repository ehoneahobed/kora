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
	 * Before an answer's own headers are written: take back a header of ours that would
	 * contradict them. A browser given `frame-ancestors` ignores `X-Frame-Options`, so of the two
	 * the answer's own must be the only one that speaks about framing.
	 */
	yieldTo(res: ServerResponse, own: Readonly<Record<string, string>>): void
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
	const defaultPolicy = !frameOptions && !policy
	if (defaultPolicy) headers.set(CONTENT_SECURITY_POLICY, DEFAULT_CONTENT_SECURITY_POLICY)
	for (const [name, value] of own.values()) {
		if (value !== null) headers.set(name, value)
	}

	return {
		apply(res) {
			for (const [name, value] of headers) res.setHeader(name, value)
		},
		yieldTo(res, answer) {
			const names = new Map(Object.entries(answer).map(([n, value]) => [n.toLowerCase(), value]))
			const answerPolicy = names.get(CONTENT_SECURITY_POLICY.toLowerCase())
			const answerFrameOptions = names.has(FRAME_OPTIONS.toLowerCase())
			if (controlsFraming(answerPolicy) && !answerFrameOptions) res.removeHeader(FRAME_OPTIONS)
			if (defaultPolicy && answerFrameOptions && answerPolicy === undefined) {
				res.removeHeader(CONTENT_SECURITY_POLICY)
			}
		},
	}
}

/** Whether a policy says who may frame the page. */
function controlsFraming(policy: string | null | undefined): boolean {
	return typeof policy === 'string' && /(^|[;,])\s*frame-ancestors(\s|;|,|$)/i.test(policy)
}
