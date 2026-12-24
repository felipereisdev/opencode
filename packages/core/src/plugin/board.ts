export * as BoardAgentsPlugin from "./board.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Permission } from "@opencode/schema/permission"
import { Effect, Stream } from "effect"
import { Agent } from "../agent.js"
import { Flag } from "../flag.js"
import { Task } from "../task.js"
import * as Prompts from "../task/prompts.js"
import { WikiAgent } from "../wiki/agent.js"

const deny = (action: string, resource = "*"): Permission.Rule => ({ action, resource, effect: "deny" })
const allow = (action: string, resource = "*"): Permission.Rule => ({ action, resource, effect: "allow" })

/** Tools no role needs: only the person creates, edits, starts and deletes tasks. */
const BOARD_WRITES = [
  "board_task_create",
  "board_task_update",
  "board_task_start",
  "board_task_delete",
  "board_comment_update",
  "board_comment_delete",
  "board_attachment_remove",
].map((tool) => deny(tool))

/**
 * A role never starts another board role. The person's `question` tool is hidden from every board agent (see
 * `BoardOrchestratorTools.hidden`): a run is unattended, so doubts go to `jev_ask` or become recorded assumptions.
 */
const UNATTENDED = [deny("subagent", "board-*"), ...BOARD_WRITES]

/**
 * The person can only ask a task's own Session, run by the orchestrator or the direct agent, for a comment in Jira. The
 * tool refuses it there too while the board's prompts drive the Session.
 */
const NO_JIRA_COMMENT = deny("jira_comment")

/** Read-only roles: no file edits, no worktrees, no files saved from the task, and only the search subagent. */
const READ_ONLY = [
  deny("edit"),
  deny("repository_checkout"),
  deny("board_attachment_save"),
  deny("subagent"),
  allow("subagent", "explore"),
]

/** Reading these asks the person by default, who is not there; the wiki must not hold what they say either. */
const NO_ENV_FILES = [deny("read", "*.env"), deny("read", "*.env.*"), allow("read", "*.env.example")]

/**
 * The board's agents. `board-orchestrator` runs a task's one Session and delegates each role to its subagent; it
 * never edits files. The roles are subagents with today's stage prompts as their instructions. All are hidden: only
 * the board starts them, and they stay out of the agent picker and of other Sessions' subagent lists. `board-wiki`
 * is no role: the board starts it in a Session of its own once a task has ended. Nor is `board-wiki-scan`, which the
 * person starts from the wiki.
 */
export const Plugin = define({
  id: "opencode.board",
  effect: Effect.fn(function* (ctx) {
    const flags = yield* Flag.Service
    yield* flags.changes().pipe(
      Stream.filter((keys) => keys.has("wiki_proactive") || keys.has("full_codemode")),
      Stream.runForEach(() => ctx.agent.reload()),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* ctx.agent.transform((editor) => {
      const proactive = flags.current().wiki_proactive.enabled
      /** With the wiki agent running after each task, the others report their discoveries instead of proposing them. */
      const instructions = (text: string) => (proactive ? Prompts.reportingToWiki(text) : text)
      const unattended = proactive ? [...UNATTENDED, deny("wiki_propose")] : UNATTENDED
      const role = [...unattended, NO_JIRA_COMMENT]
      editor.update(Task.ORCHESTRATOR, (item) => {
        item.name = Agent.Name.make("Board orchestrator")
        item.description =
          "Runs one board task from plan to pull request, delegating each role to the board's subagents."
        item.mode = "primary"
        item.hidden = true
        item.instructions = instructions(Prompts.ORCHESTRATOR)
        item.permissions.push(
          ...unattended,
          deny("edit"),
          deny("repository_checkout"),
          deny("board_attachment_save"),
          deny("subagent"),
          ...Object.values(Task.ROLE_AGENTS).map((agent) => allow("subagent", agent)),
          allow("subagent", "explore"),
        )
      })

      editor.update(Task.DIRECT, (item) => {
        item.name = Agent.Name.make("Board direct")
        item.description = "Solves one board task directly, without the plan, review and QA stages."
        item.mode = "primary"
        item.hidden = true
        item.instructions = instructions(Prompts.DIRECT)
        item.permissions.push(...unattended, deny("subagent"), allow("subagent", "explore"))
      })

      editor.update(Task.ROLE_AGENTS.plan, (item) => {
        item.name = Agent.Name.make("Board planner")
        item.description = "Investigates the repository read-only and writes a board task's plan."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = instructions(Prompts.PLANNER)
        item.permissions.push(...role, ...READ_ONLY)
      })

      editor.update(Task.ROLE_AGENTS.implement, (item) => {
        item.name = Agent.Name.make("Board implementer")
        item.description =
          "Implements one subtask of a board task, or its direct plan, or a review's fixes, test first."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = instructions(Prompts.IMPLEMENTER)
        item.permissions.push(...role)
      })

      editor.update(Task.ROLE_AGENTS.review, (item) => {
        item.name = Agent.Name.make("Board reviewer")
        item.description = "Reviews a board task's change read-only and returns APPROVED, REJECTED or BLOCKED."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = instructions(Prompts.REVIEWER)
        item.permissions.push(...role, ...READ_ONLY)
      })

      editor.update(Task.ROLE_AGENTS.qa, (item) => {
        item.name = Agent.Name.make("Board QA")
        item.description = "Checks a board task's whole branch before publishing and reports READY or BLOCKED."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = instructions(Prompts.QA)
        item.permissions.push(...role)
      })

      editor.update(WikiAgent.ID, (item) => {
        item.name = Agent.Name.make("Wiki")
        item.description = "Keeps the project's wiki: reads what a board task revealed and proposes changes to pages."
        item.mode = "primary"
        item.hidden = true
        item.instructions = WikiAgent.INSTRUCTIONS
        item.permissions.push(
          ...BOARD_WRITES,
          NO_JIRA_COMMENT,
          deny("edit"),
          deny("repository_checkout"),
          deny("board_attachment_save"),
          deny("subagent"),
          ...NO_ENV_FILES,
        )
      })

      // It works in the person's own folder, so it gets the tools that read and nothing else: no shell either.
      editor.update(WikiAgent.SCAN_ID, (item) => {
        item.name = Agent.Name.make("Wiki scan")
        item.description = "Reads a whole project and proposes the pages its wiki lacks."
        item.mode = "primary"
        item.hidden = true
        item.instructions = WikiAgent.INSTRUCTIONS
        item.permissions.push(
          deny("*"),
          ...["read", "glob", "grep", "wiki_list", "wiki_search", "wiki_read", "wiki_propose"].map((tool) =>
            allow(tool),
          ),
          ...(flags.current().full_codemode.enabled ? [allow("execute")] : []),
          ...NO_ENV_FILES,
        )
      })
    })
  }),
})
