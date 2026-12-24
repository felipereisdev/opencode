import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261224135746_registered_project_tracker",
  statements: [`ALTER TABLE \`registered_project\` ADD \`tracker\` text;`],
}

export default migration
