import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261218170659_task_report",
  statements: [`ALTER TABLE \`task\` ADD \`report\` text;`],
}

export default migration
