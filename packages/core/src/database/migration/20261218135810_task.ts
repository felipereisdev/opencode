import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261218135810_task",
  statements: [
    `
        CREATE TABLE \`task\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`title\` text NOT NULL,
          \`description\` text,
          \`model\` text,
          \`status\` text DEFAULT 'todo' NOT NULL,
          \`stage\` text,
          \`stages\` text NOT NULL,
          \`position\` integer DEFAULT 0 NOT NULL,
          \`session_id\` text,
          \`worktree\` text,
          \`branch\` text,
          \`base\` text,
          \`pull_request\` text,
          \`error\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `CREATE INDEX \`task_project_idx\` ON \`task\` (\`project_id\`);`,
    `CREATE INDEX \`task_status_idx\` ON \`task\` (\`status\`);`,
  ],
}

export default migration
