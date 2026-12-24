import { defineCommand } from 'citty'
import { type LinkedProjectOptions, linkedProject } from '../../cloud/linked-project'
import { describeData, projectData } from '../../cloud/project-data'

export interface CloudDataOptions extends LinkedProjectOptions {
	/** Print one JSON object and nothing else. */
	json?: boolean | undefined
}

/** Shows when production's data was last replaced, and from what, and what each backup holds. */
export async function runCloudData(options: CloudDataOptions = {}): Promise<void> {
	const { client, projectId } = await linkedProject(options)
	const data = projectData(projectId, await client.projectBackups(projectId))
	process.stdout.write(
		options.json ? `${JSON.stringify(data, null, 2)}\n` : `${describeData(data).join('\n')}\n`,
	)
}

export const dataCommand = defineCommand({
	meta: {
		name: 'data',
		description: "Show where production's data came from and what each backup holds",
	},
	args: {
		json: {
			type: 'boolean',
			description: 'Print one JSON object and nothing else',
			default: false,
		},
	},
	async run({ args }) {
		await runCloudData({ json: args.json === true })
	},
})
