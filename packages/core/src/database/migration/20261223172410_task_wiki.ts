import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223172410_task_wiki",
  statements: [`ALTER TABLE \`task\` ADD \`wiki_session_id\` text;`],
}

export default migration
