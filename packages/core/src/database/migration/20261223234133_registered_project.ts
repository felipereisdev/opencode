import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223234133_registered_project",
  statements: [
    `
        CREATE TABLE \`registered_project\` (
          \`id\` text PRIMARY KEY,
          \`name\` text NOT NULL,
          \`description\` text,
          \`repositories\` text NOT NULL,
          \`models\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `ALTER TABLE \`task\` ADD \`registered_project_id\` text;`,
    `ALTER TABLE \`task\` ADD \`repositories\` text DEFAULT '[]' NOT NULL;`,
    // A task's one repository moves from the columns the next migration drops. The patch leaves out what is null.
    `
        UPDATE \`task\` SET \`repositories\` = json_array(json_patch('{}', json_object(
          'name', replace(\`directory\`, rtrim(\`directory\`, replace(\`directory\`, '/', '')), ''),
          'directory', \`directory\`,
          'projectID', \`project_id\`,
          'base', \`base\`,
          'worktree', \`worktree\`,
          'branch', \`branch\`,
          'pullRequest', json(\`pull_request\`),
          'watch', json(\`pr_watch\`)
        )));
      `,
    `CREATE INDEX \`task_registered_project_idx\` ON \`task\` (\`registered_project_id\`);`,
  ],
}

export default migration
