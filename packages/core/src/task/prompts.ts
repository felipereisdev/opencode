import type { Task } from "@opencode/schema/task"

export interface Context {
  readonly task: Task.Info
  readonly comments: ReadonlyArray<Task.Comment>
  readonly attachments: ReadonlyArray<Task.Attachment>
}

const AUTHOR: Record<Task.Author, string> = { user: "person", agent: "agent", jev: "Jev" }

/** The task as an agent reads it: title, description, comments and the names of the attached files. */
export const brief = ({ task, comments, attachments }: Context) =>
  [
    `# ${task.title}`,
    task.description ? task.description : "",
    comments.length
      ? ["## Comments", ...comments.map((comment) => `- (${AUTHOR[comment.author]}) ${comment.body}`)].join("\n")
      : "",
    attachments.length
      ? ["## Attachments", ...attachments.map((file) => `- ${file.name} (${file.mime})`)].join("\n") +
        "\n\nThe attachments that fit are attached to this message. A link or image in the description or comments that points at `attachments/<id>/<name>` is the attachment of that name."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n")

/** What the stage's agent receives. The plan stage runs read-only; the others edit the task's worktree. */
export const stage = (current: Task.Stage, context: Context) => {
  switch (current) {
    case "plan":
      return `${brief(context)}\n\nInvestigate the code and write an implementation plan for this task: the files to change, the approach, and how to verify it. Do not change any file yet; the plan is reviewed before implementation.`
    case "implement":
      return "The plan was approved. Implement it now in this worktree. Keep the change focused on the task."
    case "review":
      return `Review the changes on this branch against ${context.task.base ?? "the base branch"} (git diff). Look for bugs, missing cases and leftovers, and fix what you find. Do not commit.`
    case "qa":
      return "Run the project's checks that cover this change (tests, typecheck, lint) and fix any failure. End with a short summary of what you verified. Do not commit."
  }
}

/** Writes the functional description an agent plans and implements from. */
export const describe = (
  context: Context,
) => `You are a product and engineering specialist. Read the task data below, its comments and attachments, and the repository's code in read-only mode, and write a clear, objective and complete functional description of the task in Markdown, in the same language as the task's title.

Whoever reads the description next is a planning agent and then an implementation agent that follows the text to the letter. So separate clearly what is defined from what still needs a decision.

Structure the answer with:
- **Goal**: what must be solved or delivered and why. Include what is **out of scope** when someone could do too much.
- **Context**: how the system works today in the relevant points found in the repository, comments and attachments. Cite files and symbols instead of pasting code. State only what you checked in the code.
- **Expected behavior**: business rules, flows, states and edge cases.
- **Acceptance criteria**: a verifiable checklist (\`- [ ] ...\`).
- **Open decisions**: what the description does not define and someone must decide before implementing. For each item, say in one line what is open, the options you see and why it matters. Split into **Technical** (implementation choices; do not choose, planning decides) and **Product** (rules only the person can decide). Include any contradiction you notice between the task, the comments and the code's current behavior. If nothing is open, write "None." Do not invent items.

Keep every \`attachments/<id>/<name>\` image or link from the notes where it belongs in the new text, unchanged: the page shows them from there.

Be concise: each sentence must help decide or verify something. Do not repeat a point in different sections.

Do not edit files or run shell commands. Use only file reading and search tools. Return only the final functional description in Markdown, with no preface and no comment outside the description.

The task (its current description holds the person's notes):

${brief(context)}`
