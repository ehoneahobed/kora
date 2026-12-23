import { spawn } from 'node:child_process'

/** Opens an address in the user's browser. Without one (a server, a container) it does nothing, so always print the address too. */
export function openBrowser(url: string): void {
	const [command, args] =
		process.platform === 'darwin'
			? ['open', [url]]
			: process.platform === 'win32'
				? ['cmd', ['/c', 'start', '""', url]]
				: ['xdg-open', [url]]
	try {
		const child = spawn(command, args, { stdio: 'ignore', detached: true })
		child.on('error', () => undefined)
		child.unref()
	} catch {
		// The printed address is enough.
	}
}
