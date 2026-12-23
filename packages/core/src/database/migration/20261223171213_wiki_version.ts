import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223171213_wiki_version",
  statements: [
    `
        CREATE TABLE \`wiki_version\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`page_id\` text NOT NULL,
          \`slug\` text NOT NULL,
          \`title\` text NOT NULL,
          \`summary\` text NOT NULL,
          \`content\` text NOT NULL,
          \`version\` integer NOT NULL,
          \`time_replaced\` integer NOT NULL
        );
      `,
    `CREATE UNIQUE INDEX \`wiki_version_page_version_idx\` ON \`wiki_version\` (\`page_id\`,\`version\`);`,
    `CREATE INDEX \`wiki_version_project_idx\` ON \`wiki_version\` (\`project_id\`);`,
  ],
}

export default migration
