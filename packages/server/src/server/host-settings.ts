import type { ProductionOperationalAuth, ProductionServerConfig } from './production-server'
import { InvalidServerConfigError } from './server-config-error'
import type { TrustProxySetting } from './trust-proxy'

/**
 * Fills what the app left out of its production server config from the settings a host sets
 * (Kora Cloud sets all of them; a self-hoster can set any): `KORA_TRUST_PROXY` and the
 * operational tokens `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN`, `KORA_BACKUP_TOKEN`,
 * `KORA_INSIGHTS_TOKEN`. A value the app passes always wins.
 *
 * With `operationalAuth: { mode: 'disabled' }` none of the host's tokens is read.
 *
 * @throws {InvalidServerConfigError} When `mode` is not a known value, or `'disabled'` comes with a
 *   token or `allowPublic`
 */
export function withHostSettings(
	config: ProductionServerConfig,
	env: Record<string, string | undefined> = process.env,
): ProductionServerConfig {
	// A setting that trusts no proxy (0 hops, a negative count, an empty list) is the same as
	// none: the socket address is not a client's, and the server warns. The app chose it, so
	// the host's KORA_TRUST_PROXY does not replace it.
	const trustProxy =
		config.trustProxy !== undefined
			? trustingSome(config.trustProxy)
			: parseTrustProxy(env.KORA_TRUST_PROXY)
	const auth = config.operationalAuth ?? {}
	const { trustProxy: _appTrustProxy, ...rest } = config
	if (operationalMode(auth) === 'disabled') {
		return {
			...rest,
			...(trustProxy !== undefined ? { trustProxy } : {}),
			operationalAuth: { mode: 'disabled' },
		}
	}
	const pick = (own: string | undefined, name: string): string | undefined =>
		own || env[name]?.trim() || undefined
	const adminToken = pick(auth.adminToken, 'KORA_ADMIN_TOKEN')
	const metricsToken = pick(auth.metricsToken, 'KORA_METRICS_TOKEN')
	const backupToken = pick(auth.backupToken, 'KORA_BACKUP_TOKEN')
	// An empty string passed by the app turns the host's insights token off.
	const insightsToken = auth.insightsToken ?? env.KORA_INSIGHTS_TOKEN
	return {
		...rest,
		...(trustProxy !== undefined ? { trustProxy } : {}),
		operationalAuth: {
			...auth,
			...(adminToken ? { adminToken } : {}),
			...(metricsToken ? { metricsToken } : {}),
			...(backupToken ? { backupToken } : {}),
			...(insightsToken !== undefined ? { insightsToken } : {}),
		},
	}
}

const OPERATIONAL_TOKENS = ['adminToken', 'metricsToken', 'backupToken', 'insightsToken'] as const

/**
 * Checks `operationalAuth.mode`. `'disabled'` cannot be half on: a token beside it (even an empty
 * one) or `allowPublic` (even `false`) means the app expects an endpoint that is not there.
 */
function operationalMode(auth: ProductionOperationalAuth): 'tokens' | 'disabled' {
	const mode: unknown = auth.mode ?? 'tokens'
	if (mode === 'tokens') return 'tokens'
	if (mode !== 'disabled') {
		throw new InvalidServerConfigError('operationalAuth.mode', mode, "'tokens' or 'disabled'")
	}
	for (const option of OPERATIONAL_TOKENS) {
		if (auth[option] !== undefined) {
			throw new InvalidServerConfigError(
				`operationalAuth.${option}`,
				'(a token)',
				"left out when operationalAuth.mode is 'disabled'",
			)
		}
	}
	if (auth.allowPublic !== undefined) {
		throw new InvalidServerConfigError(
			'operationalAuth.allowPublic',
			auth.allowPublic,
			"left out when operationalAuth.mode is 'disabled'",
		)
	}
	return 'disabled'
}

/** A trustProxy setting, or undefined when it trusts no proxy. */
function trustingSome(setting: TrustProxySetting): TrustProxySetting | undefined {
	if (typeof setting === 'number')
		return Number.isFinite(setting) && setting > 0 ? setting : undefined
	return setting.length > 0 ? setting : undefined
}

/**
 * `KORA_TRUST_PROXY`: a hop count (`1` for one load balancer in front) or a comma-separated list
 * of trusted proxy IPs and CIDR ranges. Empty or unreadable trusts none.
 */
export function parseTrustProxy(value: string | undefined): TrustProxySetting | undefined {
	const raw = value?.trim()
	if (!raw) return undefined
	if (/^\d+$/.test(raw)) {
		const hops = Number(raw)
		return hops > 0 ? hops : undefined
	}
	const ranges = raw
		.split(',')
		.map((entry) => entry.trim())
		.filter((entry) => /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(entry))
	return ranges.length > 0 ? ranges : undefined
}
