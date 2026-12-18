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

/** Rules every stage's agent follows. */
const COMMON = `Write your messages in the language of the task's title. Read the repository's instructions file (\`AGENTS.md\` or \`CLAUDE.md\`) and follow it.`

const NO_PUBLISH = "Do not commit, push or open a pull request: the board commits and publishes."

/** How the planner splits a task. */
const SUBTASK_RULES = `A subtask is what one implementation Session delivers and one review judges on its own, and it becomes one commit.

- Each subtask is implemented by a fresh Session that has not seen the others: it reads only the task, this plan and the repository. Give each one what it needs.
- Create as many subtasks as the task needs, cut at real boundaries in dependency order (for example the data model and its migration, then the routes, then the screen). Never one per small step: each costs a Session and a review, so it must deliver something worth reviewing alone.
- Every subtask leaves the repository building with its own tests passing. Never leave for the next one something without which the current one breaks.
- Title each subtask \`## S1 · <title>\`, numbered in implementation order. The title is also its commit subject: imperative, at most 72 characters, in the repository's commit style (read \`git log --oneline -15\`).
- In each subtask write **Goal** (one or two sentences), **Acceptance criteria covered**, **Left for later** (what deliberately comes in later subtasks, so its review does not flag it as missing), **Steps** and **Verification**.`

const STEPS = `**Steps**, in order. For each: the files and symbols to create or change, by name; the observable behavior; the tests to write before the code (test file, main scenarios, edge cases and error conditions; describe them, do not write their code).`

const mode = (choice: Task.Mode | "decide") => {
  switch (choice) {
    case "direct":
      return `## Run mode: direct

This task was judged small: one focused change, implemented in this same Session, reviewed and committed once. Do not split it into subtasks. Write the plan with ${STEPS}`
    case "split":
      return `## Run mode: split

This task was judged large: split it into subtasks.

${SUBTASK_RULES}`
    case "decide":
      return `## Run mode: your choice

Choose how this task runs:
- **direct** for a bug fix, a small or local change, or anything one focused diff covers: implemented in this same Session and committed once. Write the plan with ${STEPS}
- **split** when the work spans several layers or modules, or is too big to review as one diff: split it into subtasks.

The first line of your last message is exactly \`MODE: direct\` or \`MODE: split\`. When you split:

${SUBTASK_RULES}`
  }
}

/** The plan stage, read-only, in the task's Session. */
export const plan = (context: Context, choice: Task.Mode | "decide") => `${brief(context)}

---

You are the planning stage of this task. Investigate the repository and write the implementation plan. Do not create or modify any file: the plan is approved, by the person or by Jev, before anyone implements it.

The plan's reader is an implementation agent that follows it to the letter and does not notice a contradiction or an implicit decision on its own. Every choice it needs is made in the plan.

## How to decide

- Prefer the simplest solution that meets the requirements, the project's patterns and maintainability. Add no abstraction, setting or change the task does not require.
- Technical ambiguities, including the description's technical open decisions: decide, and record the decision with its reason.
- Product ambiguities, rules only the person can decide, including the description's product open decisions and any contradiction it points out: do not decide. List them under **Questions for the person** with the options and the one you recommend; the plan waits for the person while that list is not empty.
- Compare the description with the code. A rule the code handles differently today is a decision to make, even if the description does not list it.
- The description already holds the code's context. Do not survey it again: check only what the plan depends on, and correct in the plan what is out of date.

${mode(choice)}

## Plan content

In Markdown, in this order:
1. **Summary**: what will be done, in 2 to 4 sentences.
2. **Decisions**: each decision taken on an ambiguity, with its reason. Answer each of the description's open decisions by its name.
3. **Questions for the person**: or "None."
4. **Affected components**: files or modules and the kind of change in each.
5. The steps, or the subtasks, as the run mode above says.
6. **Verification**: the exact commands for the tests that cover the change and for the project's fast static checks (format, lint, types). Not the whole suite, coverage or a full build.
7. **Risks**: what can break and which tests, existing or new, protect it.

Tests check behavior, not internal structure. Write each step as a closed instruction: where there is a choice, avoid "consider", "if needed" or "for example": make the choice and write only it. If a choice depends on something only the implementation reveals, say which signal to watch and what to do in each case. Point to files and symbols instead of pasting code, and do not repeat the task or the instructions file. Aim for at most 300 lines.

${COMMON}

Your last message, after every tool call, is the complete plan and nothing else: the board stores it and hands it to the next stages.`

const IMPLEMENT_RULES = `- The plan is the reference solution and its technical decisions are made: do not investigate them again. Deviate only when it is wrong (it misses a requirement or does not work with the real code) or unsafe; then leave the affected part out, implement the rest if it is independent, and report the problem and the options you see. An alternative that only looks better is a suggestion for the report, not a deviation.
- Stay in scope. Improvements outside it go to the report as suggestions, not to the code.
- Test first. For each step write the test, run it and see it fail for the expected reason (not a syntax or setup error), then implement the behavior in general (never special-case the test's data) until it passes, then refactor with the tests green. Configuration, documentation, renames and purely visual changes are exempt; their related tests still pass. When the behavior already existed and you only add a test, say so.
- Keep existing tests intact. If one looks wrong, report it instead of changing it.
- Run only the tests that cover what changed, filtered by file, module or name (the plan's Verification commands), and the project's fast static checks: format, lint, types. Not the whole suite, coverage, a dependency audit or a full build.
- Fix the failures your change causes. A failure that already existed: do not fix it; report it and how you checked it existed. After 3 attempts at the same failure, stop and report what you tried.
- A business rule you cannot answer from the code, the task or its comments: do not guess. Leave that part out and report it as a blocker.
- Re-read your diff before finishing.
- ${NO_PUBLISH}`

const IMPLEMENT_REPORT = `Your last message, after every tool call, is the report:
- **Summary**: what you implemented, in 2 to 5 sentences.
- **Tests and checks**: each command and its real result line; for a test-first cycle, the failing run and the passing one.
- **Deviations from the plan**: what and why, or "None".
- **Risks, limitations and blockers**: including failures that already existed, suggestions outside the scope and existing tests that look wrong, or "None".`

/** Implementing a direct task, in the Session that planned it. */
export const implement = () => `The plan was approved. Implement it now in this worktree.

${IMPLEMENT_RULES}

${COMMON}

${IMPLEMENT_REPORT}`

const REVIEW_ORDER = `Check, in this order, and spend most of the effort on the first four:
1. The task's acceptance criteria: each one met, with evidence.
2. Business rules, edge cases and error handling.
3. Security and data integrity.
4. Regressions, including existing code the change affects.
5. Changes outside the scope.
6. Adherence to the architecture and patterns the project already uses.
7. Performance, only with concrete evidence (complexity, N+1 queries, expected data volume), never by hypothesis.
8. Needless complexity and readability, only with concrete impact, never by style preference.

Tests: each new behavior and acceptance criterion has a test; no test was weakened, skipped, removed or tied to implementation details. Passing tests do not prove the code is right: read the code.`

/** Reviewing a direct task, in its own Session, which then fixes what it finds. */
export const review = () => `Now review the change as an independent reviewer would, then fix what you find.

See everything that changed: \`git status --porcelain\` (new files show as \`??\`: read each one in full) and \`git diff HEAD\`.

${REVIEW_ORDER}

Run the tests that cover the change and the fast static checks. Fix each real problem: a bug, an unmet criterion, a regression, a missing or weakened test. Record only problems you can back with evidence (code, a failing test, a reproducible scenario, an unmet requirement): flagging a problem that does not exist costs as much as missing one. ${NO_PUBLISH}

${COMMON}

Your last message, after every tool call: each acceptance criterion MET or NOT MET with its evidence; the problems you found and how you fixed each, or "None"; the checks you ran with their result lines.`

/** The last stage, in the task's Session, over the whole branch. Its report becomes the pull request's text. */
export const qa = (context: Context, split: boolean) => {
  const base = context.task.base ?? "the base branch"
  return `Last stage before publishing: check the whole change against ${base}.

1. See the change: ${split ? `the subtasks' commits (\`git log --oneline ${base}..HEAD\`), ` : ""}\`git diff ${base}\` and the new files in \`git status --porcelain\` (\`??\`).
2. Run the project's gates for the affected parts, as the instructions file lists them: the tests of the changed modules, typecheck, lint and the format check. Fix the failures the change caused. A failure that already existed: report it, do not fix it.
3. Check every acceptance criterion of the task against the code and the test results.${split ? " Look for what crosses the subtasks: how they integrate and whether together they meet the task." : ""}
4. Look for leftovers: debug code, TODOs, stray or generated files that should not be committed.

${NO_PUBLISH} ${COMMON}

Your last message, after every tool call, is read by the person and by Jev to decide publishing, and becomes the pull request's description:
- The first line, exactly \`STATUS: READY\` or \`STATUS: BLOCKED\`.
- **Summary**: what the change does and why, in 2 to 5 sentences, for the pull request's reader.
- **Verification**: each command you ran and its real result line.
- **Acceptance criteria**: each one MET or NOT MET, with evidence.
- **Blockers**: failing checks, unmet criteria or open questions, or "None". Any blocker means \`STATUS: BLOCKED\`.`
}

const fenced = (tag: string, text: string) => `<${tag}>\n${text.trim()}\n</${tag}>`

const done = (subtasks: ReadonlyArray<Task.Subtask>) => {
  const list = subtasks.filter((sub) => sub.state === "succeeded")
  return list.length
    ? list.map((sub) => `- ${sub.id} · ${sub.title}${sub.commit ? ` (commit ${sub.commit})` : ""}`).join("\n")
    : "- None: this is the first."
}

/** Implementing one subtask, in a fresh Session of its own. */
export const subtask = (context: Context, sub: Task.Subtask) => `${brief(context)}

---

You implement one subtask of this task. The board split the task into subtasks: each is implemented in a fresh Session, reviewed on its own by another agent, then committed by the board. You have not seen the earlier subtasks' Sessions; their work is in the repository, committed.

Your subtask: **${sub.id} · ${sub.title}**

Subtasks already done:
${done(context.task.subtasks)}

The approved plan:

${fenced("plan", context.task.plan ?? "")}

- Read ${sub.id}'s section of the plan, the sections it refers to and the plan's Decisions.
- Implement only ${sub.id}. Do not start later subtasks, even when it looks easy: the review judges ${sub.id} alone against what its section says it delivers.
- The worktree may already hold part of ${sub.id} from an earlier attempt that was cut short: continue from it.
${IMPLEMENT_RULES}

${COMMON}

${IMPLEMENT_REPORT}`

/** Reviewing one subtask, read-only, in a fresh Session; the verdict goes back to the implementer. */
export const subtaskReview = (
  context: Context,
  sub: Task.Subtask,
  from: string,
  round: number,
  previous?: string,
) => `${brief(context)}

---

You review subtask **${sub.id} · ${sub.title}** of this task, implemented by another agent in this worktree. Do not change any file: your verdict goes back to the implementer, who fixes what you find.

The approved plan, a reference and not the truth (it may hold mistakes):

${fenced("plan", context.task.plan ?? "")}

## What to review

Everything that changed since commit \`${from}\`: \`git diff ${from}\` and the new files in \`git status --porcelain\` (\`??\`: read each one in full). Earlier subtasks are committed before \`${from}\`: review only ${sub.id}, against what its section of the plan says it delivers. What its **Left for later** lists is not missing: do not flag it. Do flag what ${sub.id} did that blocks or contradicts a later subtask.
${
  previous
    ? `
This is round ${round}. The previous review is below. Classify each of its findings FIXED, PARTIAL, NOT FIXED or MASKED (the symptom hidden, the cause kept), with evidence. Review the fixes and the regressions they may bring. Do not reopen a FIXED finding without new evidence, and keep the previous findings' IDs.

${fenced("previous-review", previous)}
`
    : ""
}
${REVIEW_ORDER}

Be rigorous both ways: letting a real defect through is a failure, and so is flagging a problem that does not exist, because it costs a round of rework. Record only problems you can back with evidence. If there is none, approve.

## Checks

Run the tests that cover the changed code, filtered by file, module or name, and the project's fast static checks in check mode. Not the whole suite, coverage or a full build. Use only commands that do not change the repository: no \`--fix\`, snapshot updates, migrations, installs that touch the lockfile, or commits. If the affected tests cannot run, the status is BLOCKED: do not replace running them with assumptions.

## Severity and verdict

- **P0**: an exploitable vulnerability, lost or corrupted data, essential functionality broken.
- **P1**: a bug, an unmet requirement or acceptance criterion, a regression, new behavior without a test, a test weakened to pass, a break of an established project pattern.
- **P2**: a concrete quality or behavior problem with local impact.
- **P3**: an optional improvement; at most 3, never by style preference.

The first rule that fits decides: a missing source or the affected tests not run → **BLOCKED**; any P0 or P1 → **REJECTED**; otherwise → **APPROVED**.

${COMMON}

Your last message, after every tool call, is the verdict, in this shape. The first line is the status:

\`\`\`
STATUS: APPROVED | REJECTED | BLOCKED
Reason: <one sentence>

## Acceptance criteria
<each criterion ${sub.id} covers: MET / NOT MET / NOT VERIFIABLE, with evidence>

## Checks run
<each command, passed or failed, and the relevant output line>

## Findings
<by severity, or "None">

### ${sub.id}-R${round}-01 · <P0|P1|P2|P3> · <short title>
- Where: <file:line>
- Problem:
- Evidence:
- Fix:
\`\`\``

/** Sends a rejected review back to the subtask's implementer. */
export const subtaskFix = (
  sub: Task.Subtask,
  review: string,
) => `The review of ${sub.id} rejected it. Fix only the findings below.

- For a behavior defect, first write a test that reproduces it.
- Leave alone what the review does not list.
- ${NO_PUBLISH}

${fenced("review", review)}

Your last message, after every tool call: for each finding ID, what changed, or why you did not fix it; then the checks you ran with their result lines.`

export type Verdict = "approved" | "rejected" | "blocked" | "ready"

/** The status line a review or QA report starts with, if any. */
export const verdict = (text: string): Verdict | undefined => {
  const match = text.match(/^\s*\**STATUS\**:?\**\s*(APPROVED|REJECTED|BLOCKED|READY)\b/im)
  return match ? (match[1]!.toLowerCase() as Verdict) : undefined
}

/** The mode the planner chose and the subtasks its plan lists (\`## S1 · <title>\`). */
export const parsePlan = (text: string) => {
  const chosen = text.match(/^\s*\**MODE\**:?\**\s*(direct|split)\b/im)?.[1]?.toLowerCase() as Task.Mode | undefined
  const seen = new Set<string>()
  const subtasks: Array<{ id: string; title: string }> = []
  for (const match of text.matchAll(/^#{2,4}\s*\**(S\d+)\**\s*[·:|\-–—.]\s*(.+?)\s*#*\s*$/gm)) {
    const id = match[1]!.toUpperCase()
    const title = match[2]!.replace(/\*\*/g, "").replace(/`/g, "").trim()
    if (!title || seen.has(id)) continue
    seen.add(id)
    subtasks.push({ id, title: title.length > 72 ? title.slice(0, 72).trimEnd() : title })
  }
  return { mode: chosen, subtasks }
}

/** A report without its status line, for the pull request's description. */
export const withoutStatus = (text: string) => text.replace(/^\s*\**STATUS\**:?\**[^\n]*\n+/i, "").trim()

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
