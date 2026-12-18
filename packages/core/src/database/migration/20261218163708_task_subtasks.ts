import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261218163708_task_subtasks",
  statements: [
    `ALTER TABLE \`task\` ADD \`sizing\` text;`,
    `ALTER TABLE \`task\` ADD \`plan\` text;`,
    `ALTER TABLE \`task\` ADD \`subtasks\` text;`,
  ],
}

export default migration
