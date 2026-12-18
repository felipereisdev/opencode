import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261218142630_task_notes",
  statements: [
    `
        CREATE TABLE \`task_attachment\` (
          \`id\` text PRIMARY KEY,
          \`task_id\` text NOT NULL,
          \`blob_id\` text NOT NULL,
          \`name\` text NOT NULL,
          \`mime\` text NOT NULL,
          \`size\` integer NOT NULL,
          \`author\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_task_attachment_task_id_task_id_fk\` FOREIGN KEY (\`task_id\`) REFERENCES \`task\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `
        CREATE TABLE \`task_comment\` (
          \`id\` text PRIMARY KEY,
          \`task_id\` text NOT NULL,
          \`author\` text NOT NULL,
          \`session_id\` text,
          \`body\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_task_comment_task_id_task_id_fk\` FOREIGN KEY (\`task_id\`) REFERENCES \`task\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `ALTER TABLE \`task\` ADD \`describe\` text;`,
    `CREATE INDEX \`task_attachment_task_idx\` ON \`task_attachment\` (\`task_id\`);`,
    `CREATE INDEX \`task_comment_task_idx\` ON \`task_comment\` (\`task_id\`);`,
  ],
}

export default migration
