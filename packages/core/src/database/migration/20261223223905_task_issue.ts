import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223223905_task_issue",
  statements: [`ALTER TABLE \`task_comment\` ADD \`author_name\` text;`, `ALTER TABLE \`task\` ADD \`source\` text;`],
}

export default migration
