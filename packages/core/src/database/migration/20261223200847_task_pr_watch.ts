import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223200847_task_pr_watch",
  statements: [`ALTER TABLE \`task\` ADD \`pr_watch\` text;`],
}

export default migration
