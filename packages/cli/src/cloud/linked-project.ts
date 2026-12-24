import { InvalidProjectError, KoraCloudError, KoraCloudSignInRequiredError } from '../errors'
import { findProjectRoot } from '../utils/fs-helpers'
import { KoraCloudClient } from './cloud-client'
import { readCredentials } from './credentials'
import { readProjectLink } from './project-link'

export interface LinkedProjectOptions {
	projectRoot?: string | undefined
	client?: KoraCloudClient | undefined
}

export interface LinkedProject {
	client: KoraCloudClient
	projectId: string
}

/** The Kora Cloud project this folder deploys to, and a signed-in client to ask about it. */
export async function linkedProject(options: LinkedProjectOptions = {}): Promise<LinkedProject> {
	const projectRoot = options.projectRoot ?? (await findProjectRoot())
	if (!projectRoot) throw new InvalidProjectError(process.cwd())
	const link = await readProjectLink(projectRoot)
	if (!link)
		throw new KoraCloudError(
			'This project is not linked to Kora Cloud yet. Run `kora deploy --platform kora-cloud` first.',
			'not_linked',
			null,
		)
	return { client: options.client ?? (await signedInClient()), projectId: link.projectId }
}

export async function signedInClient(): Promise<KoraCloudClient> {
	const credentials = await readCredentials()
	if (!credentials) throw new KoraCloudSignInRequiredError()
	return new KoraCloudClient(credentials.apiUrl, credentials.token)
}
