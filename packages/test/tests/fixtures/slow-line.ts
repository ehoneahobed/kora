/** A real WebSocket server behind a line that carries so many bytes a second to the device. */
import net, { type AddressInfo, type Socket } from 'node:net'
import { WsServerTransport } from '@korajs/server'
import { WebSocketServer } from 'ws'
import type { World } from './paged-world'

const TICK_MS = 20

export interface SlowLine {
	readonly url: string
	/** The rate, in bytes a second. It may change at any time. */
	rate: number
	/** Bytes carried to the device. */
	carried: number
	/** Batches with operations the server sent, by what they carry, in order. */
	readonly batches: string[]
	/** Size of each of them. */
	readonly sizes: number[]
	/** Connections made. */
	connections: number
	close(): Promise<void>
}

export async function slowLine(world: World, rate: number): Promise<SlowLine> {
	const sockets = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	const line: SlowLine = {
		url: '',
		rate,
		carried: 0,
		batches: [],
		sizes: [],
		connections: 0,
		close: async () => {
			for (const client of sockets.clients) client.terminate()
			await Promise.all([
				new Promise((resolve) => proxy.close(resolve)),
				new Promise((resolve) => sockets.close(resolve)),
			])
		},
	}
	sockets.on('connection', (socket) => {
		line.connections += 1
		const transport = new WsServerTransport(socket)
		const send = transport.send.bind(transport)
		transport.send = (message) => {
			if (message.type === 'operation-batch' && message.operations.length > 0) {
				line.batches.push(message.operations.map(({ id }) => id).join())
				line.sizes.push(JSON.stringify(message).length)
			}
			send(message)
		}
		world.server.handleConnection(transport)
	})
	const proxy = net.createServer((device: Socket) => {
		const { port } = sockets.address() as AddressInfo
		const server = net.connect(port, '127.0.0.1')
		device.on('data', (bytes) => server.write(bytes))
		const waiting: Buffer[] = []
		let size = 0
		server.on('data', (bytes: Buffer) => {
			waiting.push(bytes)
			size += bytes.length
			// The rest waits where a server cannot see it: in the buffers of its system.
			if (size > 4096) server.pause()
		})
		const timer = setInterval(() => {
			let left = Math.ceil((line.rate * TICK_MS) / 1000)
			for (let next = waiting[0]; next && left > 0; next = waiting[0]) {
				const part = next.subarray(0, left)
				device.write(part)
				line.carried += part.length
				size -= part.length
				left -= part.length
				if (part.length === next.length) waiting.shift()
				else waiting[0] = next.subarray(part.length)
			}
			if (size <= 4096) server.resume()
		}, TICK_MS)
		const end = (): void => {
			clearInterval(timer)
			device.destroy()
			server.destroy()
		}
		for (const socket of [device, server]) {
			socket.on('close', end)
			socket.on('error', end)
		}
	})
	await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
	Object.assign(line, { url: `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}` })
	return line
}
