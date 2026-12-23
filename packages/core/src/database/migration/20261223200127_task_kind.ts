import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223200127_task_kind",
  statements: [`ALTER TABLE \`task\` ADD \`kind\` text;`],
}

export default migration
