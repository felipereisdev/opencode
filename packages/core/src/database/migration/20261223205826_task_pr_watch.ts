import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223205826_task_pr_watch",
  statements: [`ALTER TABLE \`task\` ADD \`pr_watch\` text;`],
}

export default migration
