// @korajs/cli — public API
// Every export here is a public API commitment. Be explicit.

// === Types ===
export type { PackageManager, TemplateName, TemplateContext, TemplateInfo } from './types'
export { PACKAGE_MANAGERS, TEMPLATES, TEMPLATE_INFO } from './types'

// === Errors ===
export {
	CliError,
	DeployPlatformUnavailableError,
	DevServerError,
	InvalidProjectError,
	ProjectExistsError,
	SchemaNotFoundError,
	UpgradeError,
} from './errors'

// === Agent guidance (programmatic use) ===
export { agentsCommand } from './commands/agents/agents-command'
export {
	AGENTS_FRAMEWORKS,
	detectFrameworkFromManifest,
	generateAgentsMd,
	isAgentsFramework,
	type AgentsFramework,
} from './commands/agents/agents-md-content'

// === Type Generation (programmatic use) ===
export { generateTypes } from './commands/generate/type-generator'
export { deployCommand } from './commands/deploy/deploy-command'
export {
	DEPLOY_PLATFORMS,
	IMPLEMENTED_DEPLOY_PLATFORMS,
	isDeployPlatform,
	isImplementedDeployPlatform,
	type ContextAwareDeployAdapter,
	type BuildArtifacts,
	type DeployAdapter,
	type DeployPlatform,
	type DeploymentStatus,
	type DeploymentStatusReport,
	type DeployResult,
	type LogLine,
	type LogOptions,
	type ProjectConfig,
	type ProvisionResult,
} from './commands/deploy/adapters/adapter'
export type { CloudDeploymentDetails, VersionSource } from './cloud/deployment-details'
export {
	FlyAdapter,
	NodeFlyCommandRunner,
	type FlyAdapterContext,
	type FlyAdapterOptions,
	type FlyCommandResult,
	type FlyCommandRunner,
} from './commands/deploy/adapters/fly-adapter'
export { createDeployAdapter } from './commands/deploy/adapters/factory'
export {
	NodeRailwayCommandRunner,
	RailwayAdapter,
	type RailwayAdapterContext,
	type RailwayAdapterOptions,
	type RailwayCommandResult,
	type RailwayCommandRunner,
} from './commands/deploy/adapters/railway-adapter'
export { StubDeployAdapter } from './commands/deploy/adapters/stub-adapter'
export {
	readDeployState,
	resetDeployState,
	resolveDeployDirectory,
	resolveDeployStatePath,
	updateDeployState,
	writeDeployState,
	type DeployState,
	type DeployStateCreateInput,
	type DeployStatePatch,
} from './commands/deploy/state/deploy-state'
export {
	generateDockerIgnore,
	generateDeployPackageJson,
	generateDockerfile,
	writeDockerIgnoreArtifact,
	writeDockerfileArtifact,
	type DockerfileOptions,
} from './commands/deploy/artifacts/dockerfile-generator'
export {
	generateFlyToml,
	writeFlyTomlArtifact,
	type FlyTomlOptions,
} from './commands/deploy/artifacts/fly-toml-generator'
export {
	generateRailwayJson,
	writeRailwayJsonArtifact,
	type RailwayJsonOptions,
} from './commands/deploy/artifacts/railway-json-generator'
export {
	buildClient,
	type ClientBuildOptions,
	type ClientBuildResult,
} from './commands/deploy/builder/client-builder'
export {
	bundleServer,
	type ServerBundleOptions,
	type ServerBundleResult,
} from './commands/deploy/builder/server-bundler'
export {
	validateProjectName,
	type ProjectNameValidationResult,
} from './commands/create/project-name'
export {
	determineTemplateFromSelections,
	isAuthValue,
	isDatabaseProviderValue,
	isDatabaseValue,
	isFrameworkValue,
	type AuthOption,
	type DatabaseOption,
	type DatabaseProviderOption,
	type FrameworkOption,
	type TemplateSelectionInput,
} from './commands/create/options'
export {
	resolveCreatePreferencesFlow,
	saveResolvedPreferences,
	shouldSavePreferences,
	type CreateFlags,
	type PreferenceResolutionResult,
} from './commands/create/preferences-flow'
export { applySyncProviderPreset } from './commands/create/sync-provider-preset'

// === Prompt Abstractions ===
export {
	createPromptClient,
	ClackPromptClient,
	ReadlinePromptClient,
	PromptCancelledError,
	type PromptClient,
	type SelectOption,
} from './prompts/prompt-client'
export {
	getDefaultCreatePreferences,
	getCreatePreferencesOrDefault,
	PreferenceStore,
	type CreatePreferences,
} from './prompts/preferences'

// === Upgrade (programmatic use) ===
export { upgradeCommand } from './commands/upgrade/upgrade-command'
export {
	runUpgrade,
	type UpgradeDependencies,
	type UpgradeOptions,
	type UpgradeResult,
} from './upgrade/upgrade'
export { CODEMODS } from './upgrade/codemods/registry'
export type {
	Codemod,
	CodemodContext,
	CodemodEdit,
	CodemodFinding,
	CodemodResult,
	SourceFile,
} from './upgrade/codemods/types'
export type { PackageRegistryInfo, RegistryLookup } from './upgrade/registry'
export type { CommandRunner } from './upgrade/runner'
