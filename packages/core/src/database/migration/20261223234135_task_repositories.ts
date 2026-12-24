import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223234135_task_repositories",
  statements: [
    `ALTER TABLE \`task\` DROP COLUMN \`directory\`;`,
    `ALTER TABLE \`task\` DROP COLUMN \`branch\`;`,
    `ALTER TABLE \`task\` DROP COLUMN \`base\`;`,
    `ALTER TABLE \`task\` DROP COLUMN \`pull_request\`;`,
    `ALTER TABLE \`task\` DROP COLUMN \`pr_watch\`;`,
  ],
}

export default migration
