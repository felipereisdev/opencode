import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223165114_task_autopilot",
  statements: [`ALTER TABLE \`task\` ADD \`depends_on\` text;`, `ALTER TABLE \`task\` ADD \`autopilot\` text;`],
}

export default migration
