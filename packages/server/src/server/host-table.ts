import type { IncomingMessage } from 'node:http'
import { InvalidServerConfigError } from './server-config-error'

/** Dot-separated lower-case labels, at least two: no port, trailing dot, address or wildcard. */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/

/**
 * Whether `name` is a host name a shared server can serve: lower-case ASCII labels, at least two
 * of them, 253 characters at most. Not an IP address, and not a punycode (`xn--`) name, which can
 * be made to look like another one.
 */
export function isServableHostName(name: string): boolean {
	if (name.length > 253 || !HOST_NAME.test(name)) return false
	const labels = name.split('.')
	if (labels.some((label) => label.startsWith('xn--'))) return false
	// A numeric last label is an IPv4 address in one of its many spellings.
	return !/^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1] ?? '')
}

/** Which host each request is for, decided once per request from its one `Host` header. */
export interface HostTable<T> {
	/**
	 * What serves this request's host, or null: an unknown or malformed name, none or several
	 * `Host` headers, or an absolute request target naming another host. Forwarding headers are
	 * never looked at.
	 *
	 * @param listeningPort - A `Host` may carry this port and no other
	 */
	find(req: IncomingMessage, listeningPort: number | undefined): T | null
}

/**
 * Build the table. Lookups are exact: no wildcard, no parent domain.
 *
 * @throws {InvalidServerConfigError} For a name that cannot be served, or one named twice
 */
export function createHostTable<T>(
	groups: readonly { readonly option: string; readonly hosts: readonly string[]; target: T }[],
): HostTable<T> {
	const table = new Map<string, T>()
	for (const { option, hosts, target } of groups) {
		for (const [index, given] of hosts.entries()) {
			const name = typeof given === 'string' ? given.toLowerCase() : ''
			if (!isServableHostName(name)) {
				throw new InvalidServerConfigError(
					`${option}[${index}]`,
					given,
					'a host name such as "shop.example.com", without a port, scheme or wildcard',
					'createSharedServer',
				)
			}
			if (table.has(name)) {
				throw new InvalidServerConfigError(
					`${option}[${index}]`,
					given,
					'a host name used only once',
					'createSharedServer',
				)
			}
			table.set(name, target)
		}
	}
	return {
		find(req, listeningPort) {
			const name = requestedHost(req, listeningPort)
			return name === null ? null : (table.get(name) ?? null)
		},
	}
}

function requestedHost(req: IncomingMessage, listeningPort: number | undefined): string | null {
	// `req.headers.host` silently keeps the first of several: read what was sent.
	let header: string | null = null
	for (let index = 0; index < req.rawHeaders.length; index += 2) {
		if (req.rawHeaders[index]?.toLowerCase() !== 'host') continue
		if (header !== null) return null
		header = req.rawHeaders[index + 1] ?? ''
	}
	if (header === null) return null
	const name = hostNameOf(header, listeningPort)
	if (name === null) return null

	// An absolute target ("GET http://name/ HTTP/1.1") names a host of its own. A proxy may
	// route by either, so they must agree.
	const target = req.url ?? '/'
	if (!target.startsWith('/') && target !== '*') {
		const authority = /^https?:\/\/([^/?#]*)/i.exec(target)?.[1]
		if (authority === undefined || hostNameOf(authority, listeningPort) !== name) return null
	}
	return name
}

function hostNameOf(value: string, listeningPort: number | undefined): string | null {
	let name = value.toLowerCase()
	if (listeningPort !== undefined && name.endsWith(`:${listeningPort}`)) {
		name = name.slice(0, -`:${listeningPort}`.length)
	}
	return isServableHostName(name) ? name : null
}
