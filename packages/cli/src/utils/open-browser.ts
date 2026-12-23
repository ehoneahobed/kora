import { spawn } from 'node:child_process'

/** Opens an address in the user's browser. Without one (a server, a container) it does nothing, so always print the address too. */
export function openBrowser(url: string): void {
	const command = browserCommand(url, process.platform)
	if (!command) return
	try {
		const child = spawn(command[0], command[1], { stdio: 'ignore', detached: true })
		child.on('error', () => undefined)
		child.unref()
	} catch {
		// The printed address is enough.
	}
}

/** What opens an address on this system, or null for one that shouldn't be handed to it. */
export function browserCommand(
	url: string,
	platform: NodeJS.Platform,
): [command: string, args: string[]] | null {
	if (!URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol)) return null
	if (platform === 'darwin') return ['open', [url]]
	if (platform !== 'win32') return ['xdg-open', [url]]
	// `start` belongs to the command shell, which would run what follows an & and expand %NAME%.
	if (/[^\w\-.~:/?#@=+%]|%(?![0-9A-F]{2})/i.test(url)) return null
	return ['cmd', ['/c', 'start', '""', url]]
}
