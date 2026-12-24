/** Enough rounds for any encoding a client sends on purpose; each decodes one more layer. */
const MAX_DECODE_ROUNDS = 5

/**
 * Whether a URL path names the operational namespace (`/__kora` and everything under it), however
 * it is written: percent-encoded (once or several times), with extra or backward slashes, dot
 * segments, or other letter case. A server whose operational endpoints are switched off answers
 * all of these as a path that does not exist, so none of them reaches a route, a file or the app
 * shell under another spelling.
 *
 * @param pathname - The path of a request, without its query
 * @returns True for `/__kora`, `/__kora/...` and every other way to write them
 *
 * @example
 * ```typescript
 * isOperationalPath('/%5F_kora/status') // true
 * isOperationalPath('/__korax') // false
 * ```
 */
export function isOperationalPath(pathname: string): boolean {
	let path = pathname
	for (let round = 0; ; round++) {
		if (namesOperational(path)) return true
		if (round >= MAX_DECODE_ROUNDS) return false
		let decoded: string
		try {
			decoded = decodeURIComponent(path)
		} catch {
			// Not valid encoding: no handler decodes it either.
			return false
		}
		if (decoded === path) return false
		path = decoded
	}
}

/**
 * {@link isOperationalPath} for a request: its parsed path, and its target as sent, which URL
 * parsing can read differently (`//__kora/status` parses as a host and `/status`).
 */
export function targetsOperational(target: string | undefined, pathname: string): boolean {
	if (isOperationalPath(pathname)) return true
	return target?.startsWith('/') === true && isOperationalPath(target.split('?')[0] ?? '')
}

function namesOperational(path: string): boolean {
	const segments: string[] = []
	for (const segment of path.split(/[/\\]+/)) {
		if (segment === '' || segment === '.') continue
		if (segment === '..') segments.pop()
		else segments.push(segment)
	}
	return segments[0]?.toLowerCase() === '__kora'
}
