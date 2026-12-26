/**
 * Milliseconds from a clock that only runs forward, for deadlines, backoffs and ages.
 *
 * `Date.now()` steps when a person, NTP or the network sets the device's clock. A deadline
 * kept in it then ends at once, or not for days. The value has no meaning by itself and
 * must never be stored or sent: it starts anew with every page or process.
 *
 * @returns Milliseconds since an arbitrary moment. Falls back to the wall clock in a
 * runtime without `performance`.
 */
export function monotonicNow(): number {
	return typeof performance === 'undefined' ? Date.now() : performance.now()
}
