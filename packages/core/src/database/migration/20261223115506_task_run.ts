import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223115506_task_run",
  statements: [`ALTER TABLE \`task\` ADD \`run\` text;`],
}

export default migration
