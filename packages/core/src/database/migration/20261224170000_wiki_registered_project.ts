import type { DatabaseMigration } from "../migration.js"

/** The registered project that has the repository a row is under: the first registered one when several do. */
const owner = (table: string) => `(
          SELECT p.id FROM registered_project p, json_each(p.repositories) r
          WHERE json_extract(r.value, '$.projectID') = ${table}.project_id
          ORDER BY p.time_created, p.id LIMIT 1
        )`
const move = (table: string) => `
        UPDATE ${table} SET project_id = ${owner(table)}
        WHERE ${owner(table)} IS NOT NULL;
      `
const slug = (table: string) => `
        UPDATE ${table} SET slug = (SELECT w.slug FROM wiki_page w WHERE w.id = ${table}.page_id)
        WHERE page_id IN (SELECT id FROM wiki_page);
      `

// A wiki belongs to a registered project instead of each of its repositories.
const migration: DatabaseMigration.Migration = {
  id: "20261224170000_wiki_registered_project",
  statements: [
    // Two repositories of one project may each have a page with the same slug: the later one gets its repository's ID.
    `
        UPDATE wiki_page SET slug = slug || '-' || lower(substr(project_id, 1, 8))
        WHERE EXISTS (
          SELECT 1 FROM wiki_page other
          WHERE other.slug = wiki_page.slug AND other.rowid < wiki_page.rowid
            AND ${owner("other")} = ${owner("wiki_page")}
        );
      `,
    slug("wiki_version"),
    slug("wiki_proposal"),
    move("wiki_page"),
    move("wiki_version"),
    move("wiki_proposal"),
  ],
}

export default migration
