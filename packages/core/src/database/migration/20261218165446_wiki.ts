import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261218165446_wiki",
  statements: [
    `
        CREATE TABLE \`wiki_page\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`slug\` text NOT NULL,
          \`title\` text NOT NULL,
          \`summary\` text NOT NULL,
          \`content\` text NOT NULL,
          \`version\` integer DEFAULT 1 NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `
        CREATE TABLE \`wiki_proposal\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`page_id\` text,
          \`slug\` text NOT NULL,
          \`title\` text NOT NULL,
          \`summary\` text NOT NULL,
          \`content\` text NOT NULL,
          \`base_version\` integer,
          \`rationale\` text NOT NULL,
          \`status\` text DEFAULT 'pending' NOT NULL,
          \`author\` text NOT NULL,
          \`session_id\` text,
          \`task_id\` text,
          \`decision\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `CREATE UNIQUE INDEX \`wiki_page_project_slug_idx\` ON \`wiki_page\` (\`project_id\`,\`slug\`);`,
    `CREATE INDEX \`wiki_proposal_project_status_idx\` ON \`wiki_proposal\` (\`project_id\`,\`status\`);`,
    `CREATE INDEX \`wiki_proposal_session_idx\` ON \`wiki_proposal\` (\`session_id\`);`,
  ],
}

export default migration
