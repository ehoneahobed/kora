import { defineCommand } from 'citty'
import { agentsCommand } from './commands/agents/agents-command'
import { backupCommand } from './commands/backup/backup-command'
import { cloudCommand } from './commands/cloud/cloud-command'
import { compactCommand } from './commands/compact/compact-command'
import { createCommand } from './commands/create/create-command'
import { deployCommand } from './commands/deploy/deploy-command'
import { devCommand } from './commands/dev/dev-command'
import { doctorCommand } from './commands/doctor/doctor-command'
import { exportCommand } from './commands/export/export-command'
import { generateCommand } from './commands/generate/generate-command'
import { importCommand } from './commands/import/import-command'
import { loginCommand, logoutCommand, whoamiCommand } from './commands/login/login-command'
import { logsCommand } from './commands/logs/logs-command'
import { migrateCommand } from './commands/migrate/migrate-command'
import { statusCommand } from './commands/status/status-command'
import { studioCommand } from './commands/studio/studio-command'
import { upgradeCommand } from './commands/upgrade/upgrade-command'
import { flagsAfterSubcommand, foldOptionValues } from './utils/argv'
import { runCli } from './utils/run-cli'

const main = defineCommand({
	meta: {
		name: 'kora',
		description: 'Kora.js, the offline-first application framework',
	},
	subCommands: {
		'agents-md': agentsCommand,
		backup: backupCommand,
		cloud: cloudCommand,
		compact: compactCommand,
		create: createCommand,
		dev: devCommand,
		doctor: doctorCommand,
		deploy: deployCommand,
		export: exportCommand,
		generate: generateCommand,
		import: importCommand,
		login: loginCommand,
		logout: logoutCommand,
		logs: logsCommand,
		migrate: migrateCommand,
		status: statusCommand,
		studio: studioCommand,
		upgrade: upgradeCommand,
		whoami: whoamiCommand,
	},
})

void runCli(main, flagsAfterSubcommand(foldOptionValues(process.argv.slice(2))))
