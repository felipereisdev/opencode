//! Board tasks from the fork's `/api/experimental/task` routes (`packages/schema/src/task.ts`):
//! a task runs plan → implement → review → QA in one Session on its own worktree branch.

use serde_json::{Map, Value};

use super::task_issue::{ProjectRepository, TaskSource, parse_project_repository, parse_task_source};
use super::{ModelRef, Tokens};

/// The four stages a task runs through, in order; the board card draws one trail bar each.
pub const TASK_STAGES: [TaskStage; 4] = [TaskStage::Plan, TaskStage::Implement, TaskStage::Review, TaskStage::Qa];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TaskStage {
    Plan,
    Implement,
    Review,
    Qa,
}

impl TaskStage {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "plan" => Self::Plan,
            "implement" => Self::Implement,
            "review" => Self::Review,
            "qa" => Self::Qa,
            _ => return None,
        })
    }

    pub const fn key(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Implement => "implement",
            Self::Review => "review",
            Self::Qa => "qa",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TaskStageState {
    #[default]
    Pending,
    Running,
    Succeeded,
    Failed,
}

impl TaskStageState {
    fn parse(s: &str) -> Self {
        match s {
            "running" => Self::Running,
            "succeeded" => Self::Succeeded,
            "failed" => Self::Failed,
            _ => Self::Pending,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TaskKind {
    Feature,
    Improvement,
    Bug,
}

impl TaskKind {
    pub const ALL: [Self; 3] = [Self::Feature, Self::Improvement, Self::Bug];

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "feature" => Self::Feature,
            "improvement" => Self::Improvement,
            "bug" => Self::Bug,
            _ => return None,
        })
    }

    pub const fn key(self) -> &'static str {
        match self {
            Self::Feature => "feature",
            Self::Improvement => "improvement",
            Self::Bug => "bug",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskStatus {
    Todo,
    Queued,
    Running,
    AwaitingPlan,
    AwaitingPublish,
    Publishing,
    Done,
    Failed,
}

impl TaskStatus {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "todo" => Self::Todo,
            "queued" => Self::Queued,
            "running" => Self::Running,
            "awaiting_plan" => Self::AwaitingPlan,
            "awaiting_publish" => Self::AwaitingPublish,
            "publishing" => Self::Publishing,
            "done" => Self::Done,
            "failed" => Self::Failed,
            _ => return None,
        })
    }

    /// Whether the task waits for the reader to approve its plan or its result.
    pub const fn awaits_approval(self) -> bool {
        matches!(self, Self::AwaitingPlan | Self::AwaitingPublish)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskPullRequestState {
    Open,
    Merged,
    Closed,
}

impl TaskPullRequestState {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "open" => Self::Open,
            "merged" => Self::Merged,
            "closed" => Self::Closed,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskPullRequestChecks {
    None,
    Pending,
    Passing,
    Failing,
}

impl TaskPullRequestChecks {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "none" => Self::None,
            "pending" => Self::Pending,
            "passing" => Self::Passing,
            "failing" => Self::Failing,
            _ => return None,
        })
    }
}

/// Spend and token totals accumulated across a task's sessions and subtasks.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TaskUsage {
    pub cost: f64,
    pub tokens: Tokens,
}

impl TaskUsage {
    pub fn total_tokens(&self) -> u64 {
        self.tokens
            .input
            .saturating_add(self.tokens.output)
            .saturating_add(self.tokens.reasoning)
            .saturating_add(self.tokens.cache_read)
            .saturating_add(self.tokens.cache_write)
    }
}

/// The forge that hosts a pull or merge request. Rows saved without `host` are GitHub.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TaskHost {
    #[default]
    GitHub,
    GitLab,
}

impl TaskHost {
    pub fn parse(s: &str) -> Self {
        match s {
            "gitlab" => Self::GitLab,
            _ => Self::GitHub,
        }
    }

    pub const fn key(self) -> &'static str {
        match self {
            Self::GitHub => "github",
            Self::GitLab => "gitlab",
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::GitHub => "GitHub",
            Self::GitLab => "GitLab",
        }
    }

    pub const fn is_gitlab(self) -> bool {
        matches!(self, Self::GitLab)
    }
}

/// A saved GitHub or GitLab host connection for board tasks. The token is never returned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitHostConnection {
    pub id: String,
    pub provider: TaskHost,
    pub name: String,
    pub url: String,
    pub username: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TaskInfo {
    pub id: String,
    pub project_id: String,
    pub directory: String,
    pub title: String,
    pub description: Option<String>,
    pub kind: Option<TaskKind>,
    pub status: TaskStatus,
    /// The next stage to run, or the one running; `None` once every stage succeeded.
    pub stage: Option<TaskStage>,
    /// Per-stage state in [`TASK_STAGES`] order.
    pub stages: [TaskStageState; 4],
    pub position: u64,
    pub session_id: Option<String>,
    pub worktree: Option<String>,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub pull_request: Option<String>,
    pub pull_number: Option<u64>,
    /// The pull request opened as a draft: QA reported a blocker, or Jev doubted it.
    pub pull_draft: bool,
    /// The forge hosting the pull or merge request. Absent on the wire means GitHub.
    pub pull_host: TaskHost,
    /// Watched pull request state (`None` when the PR is not watched).
    pub pull_state: Option<TaskPullRequestState>,
    pub pull_checks: Option<TaskPullRequestChecks>,
    pub pull_changes_requested: bool,
    pub pull_checked_at: Option<i64>,
    pub pull_needs_attention: bool,
    /// The issue the task was imported from.
    pub source: Option<TaskSource>,
    pub error: Option<String>,
    /// The model this task's stages run with; `None` follows the board's settings.
    pub model: Option<ModelRef>,
    /// An agent writing the functional description, or why it could not.
    pub describe: Option<TaskDescribe>,
    /// Whether the task runs directly or split into subtasks, and who chose; `None` until it is planned.
    pub sizing: Option<TaskSizing>,
    /// How Start ran the task. `None` until it starts; treat a missing value as orchestrated.
    pub run: Option<TaskRun>,
    /// The plan as the planning agent wrote it (Markdown).
    pub plan: Option<String>,
    /// The plan's subtasks, in order; empty unless the task is split.
    pub subtasks: Vec<TaskSubtask>,
    /// Tasks that must be done before this one starts; its branch starts from theirs.
    pub depends_on: Vec<String>,
    pub comments: u64,
    pub attachments: u64,
    pub usage: Option<TaskUsage>,
    pub updated: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TaskDescribe {
    Running,
    Failed(String),
}

/// How a task runs: in its one Session with one commit, or as subtasks committed one by one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskMode {
    Direct,
    Split,
}

/// How Start runs the task: the stage pipeline, or one Session that solves it directly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskRun {
    Orchestrated,
    Direct,
}

impl TaskRun {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "orchestrated" => Self::Orchestrated,
            "direct" => Self::Direct,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskSizing {
    pub mode: TaskMode,
    /// Jev chose; otherwise the planning agent did.
    pub by_jev: bool,
    /// Jev's score, such as "split 82%".
    pub detail: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SubtaskState {
    #[default]
    Pending,
    Implementing,
    Reviewing,
    Succeeded,
    Failed,
}

impl SubtaskState {
    fn parse(s: &str) -> Self {
        match s {
            "implementing" => Self::Implementing,
            "reviewing" => Self::Reviewing,
            "succeeded" => Self::Succeeded,
            "failed" => Self::Failed,
            _ => Self::Pending,
        }
    }
}

/// One part of a split task (`S1`, `S2`, ...), implemented and reviewed in Sessions of its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskSubtask {
    pub id: String,
    pub title: String,
    pub state: SubtaskState,
    pub session_id: Option<String>,
    pub review_session_id: Option<String>,
    /// Review rounds run so far.
    pub rounds: u64,
    pub commit: Option<String>,
}

impl TaskInfo {
    /// Whether this task has a watched pull request that is still open.
    pub const fn pr_open(&self) -> bool {
        matches!(self.pull_state, Some(TaskPullRequestState::Open))
    }

    /// Whether this task is currently fixing its open pull request.
    pub const fn pr_fixing(&self) -> bool {
        self.pr_open() && matches!(self.status, TaskStatus::Queued | TaskStatus::Running | TaskStatus::Publishing)
    }

    /// The first task this one still waits for while it is queued: one in `tasks` that is not
    /// done and has not published a pull request yet.
    pub fn waiting_for<'a>(&self, tasks: &'a [TaskInfo]) -> Option<&'a TaskInfo> {
        if self.status != TaskStatus::Queued {
            return None;
        }
        self.depends_on
            .iter()
            .find_map(|id| tasks.iter().find(|task| task.id == *id && task.status != TaskStatus::Done && task.pull_request.is_none()))
    }

    /// Stages that succeeded, for the trail's "n/4" count.
    pub fn done_stages(&self) -> usize {
        self.stages.iter().filter(|s| **s == TaskStageState::Succeeded).count()
    }

    /// The subtask being worked on, or the one that failed, with its 1-based position.
    pub fn current_subtask(&self) -> Option<(usize, &TaskSubtask)> {
        self.subtasks
            .iter()
            .enumerate()
            .find(|(_, s)| matches!(s.state, SubtaskState::Implementing | SubtaskState::Reviewing | SubtaskState::Failed))
            .or_else(|| self.subtasks.iter().enumerate().find(|(_, s)| s.state == SubtaskState::Pending))
            .map(|(i, s)| (i + 1, s))
    }
}

fn parse_sizing(v: &Value) -> Option<TaskSizing> {
    let mode = match v.get("mode").and_then(Value::as_str)? {
        "split" => TaskMode::Split,
        "direct" => TaskMode::Direct,
        _ => return None,
    };
    Some(TaskSizing { mode, by_jev: v.get("by").and_then(Value::as_str) == Some("jev"), detail: string(v, "detail") })
}

fn parse_subtask(v: &Value) -> Option<TaskSubtask> {
    Some(TaskSubtask {
        id: string(v, "id")?,
        title: string(v, "title").unwrap_or_default(),
        state: v.get("state").and_then(Value::as_str).map(SubtaskState::parse).unwrap_or_default(),
        session_id: string(v, "sessionID"),
        review_session_id: string(v, "reviewSessionID"),
        rounds: v.get("rounds").and_then(Value::as_u64).unwrap_or(0),
        commit: string(v, "commit"),
    })
}

fn parse_u64(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| {
            v.as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(|n| n.round().min(u64::MAX as f64) as u64)
        })
        .unwrap_or(0)
}

fn parse_usage(v: &Value) -> Option<TaskUsage> {
    if !v.is_object() {
        return None;
    }
    let cost = v.get("cost").and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0).unwrap_or(0.0);
    let tokens_val = v.get("tokens");
    let cache_val = tokens_val.and_then(|t| t.get("cache"));
    let tokens = Tokens {
        input: tokens_val.and_then(|t| t.get("input")).map_or(0, parse_u64),
        output: tokens_val.and_then(|t| t.get("output")).map_or(0, parse_u64),
        reasoning: tokens_val.and_then(|t| t.get("reasoning")).map_or(0, parse_u64),
        cache_read: cache_val.and_then(|c| c.get("read")).map_or(0, parse_u64),
        cache_write: cache_val.and_then(|c| c.get("write")).map_or(0, parse_u64),
    };
    Some(TaskUsage { cost, tokens })
}

pub(super) fn string(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Parses one `Task.Info`, unwrapping `{ data: ... }`.
pub fn parse_task(v: &Value) -> Option<TaskInfo> {
    let v = v.get("data").filter(|d| d.is_object()).unwrap_or(v);
    let stages_obj = v.get("stages").and_then(Value::as_object);
    let stage_state = |stage: TaskStage| {
        stages_obj
            .and_then(|m: &Map<String, Value>| m.get(stage.key()))
            .and_then(Value::as_str)
            .map(TaskStageState::parse)
            .unwrap_or_default()
    };
    let pr = v.get("pullRequest");
    Some(TaskInfo {
        id: string(v, "id")?,
        project_id: string(v, "projectID").unwrap_or_default(),
        directory: string(v, "directory").unwrap_or_default(),
        title: string(v, "title")?,
        description: string(v, "description"),
        kind: v.get("kind").and_then(Value::as_str).and_then(TaskKind::parse),
        status: v.get("status").and_then(Value::as_str).and_then(TaskStatus::parse)?,
        stage: v.get("stage").and_then(Value::as_str).and_then(TaskStage::parse),
        stages: TASK_STAGES.map(stage_state),
        position: v.get("position").and_then(Value::as_u64).unwrap_or(0),
        session_id: string(v, "sessionID"),
        worktree: string(v, "worktree"),
        branch: string(v, "branch"),
        base: string(v, "base"),
        pull_request: pr.and_then(|p| string(p, "url")),
        pull_number: pr.and_then(|p| p.get("number")).and_then(Value::as_u64),
        pull_draft: pr.and_then(|p| p.get("draft")).and_then(Value::as_bool).unwrap_or(false),
        pull_host: pr.and_then(|p| p["host"].as_str()).map(TaskHost::parse).unwrap_or_default(),
        pull_state: pr.and_then(|p| p.get("state")).and_then(Value::as_str).and_then(TaskPullRequestState::parse),
        pull_checks: pr.and_then(|p| p.get("checks")).and_then(Value::as_str).and_then(TaskPullRequestChecks::parse),
        pull_changes_requested: pr.and_then(|p| p.get("changesRequested")).and_then(Value::as_bool).unwrap_or(false),
        pull_checked_at: pr.and_then(|p| p.get("checkedAt")).and_then(Value::as_i64),
        pull_needs_attention: pr.and_then(|p| p.get("needsAttention")).and_then(Value::as_bool).unwrap_or(false),
        source: v.get("source").and_then(parse_task_source),
        error: string(v, "error"),
        model: v.get("model").filter(|m| m.is_object()).map(ModelRef::parse).filter(|m| !m.is_empty()),
        describe: v.get("describe").and_then(|d| match d.get("state").and_then(Value::as_str) {
            Some("running") => Some(TaskDescribe::Running),
            Some("failed") => Some(TaskDescribe::Failed(string(d, "error").unwrap_or_default())),
            _ => None,
        }),
        sizing: v.get("sizing").and_then(parse_sizing),
        run: v.get("run").and_then(Value::as_str).and_then(TaskRun::parse),
        plan: string(v, "plan").filter(|p| !p.trim().is_empty()),
        subtasks: v.get("subtasks").and_then(Value::as_array).map(|list| list.iter().filter_map(parse_subtask).collect()).unwrap_or_default(),
        depends_on: v
            .get("dependsOn")
            .and_then(Value::as_array)
            .map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default(),
        comments: v.get("comments").and_then(Value::as_u64).unwrap_or(0),
        attachments: v.get("attachments").and_then(Value::as_u64).unwrap_or(0),
        usage: v.get("usage").and_then(parse_usage),
        updated: v.get("time").and_then(|t| t.get("updated")).and_then(Value::as_i64).unwrap_or(0),
    })
}

/// Parses `{ data: Task.Info[] }` (or a bare array).
pub fn parse_tasks(v: &Value) -> Vec<TaskInfo> {
    let items = v.get("data").and_then(Value::as_array).or_else(|| v.as_array());
    items.map(|arr| arr.iter().filter_map(parse_task).collect()).unwrap_or_default()
}

/// Who wrote a comment or added a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskAuthor {
    User,
    Agent,
    Jev,
    /// Someone on the issue the task was imported from.
    External,
}

impl TaskAuthor {
    fn parse(s: &str) -> Self {
        match s {
            "agent" => Self::Agent,
            "external" => Self::External,
            "jev" => Self::Jev,
            _ => Self::User,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct TaskComment {
    pub id: String,
    pub author: TaskAuthor,
    /// The username on the issue's host, for an [`TaskAuthor::External`] author.
    pub author_name: Option<String>,
    pub session_id: Option<String>,
    /// Markdown.
    pub body: String,
    pub created: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TaskAttachment {
    pub id: String,
    pub blob_id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub author: TaskAuthor,
    pub created: i64,
}

fn items(v: &Value) -> &[Value] {
    v.get("data").and_then(Value::as_array).or_else(|| v.as_array()).map(Vec::as_slice).unwrap_or_default()
}

fn created(v: &Value) -> i64 {
    v.get("time").and_then(|t| t.get("created")).and_then(Value::as_i64).unwrap_or(0)
}

fn author(v: &Value) -> TaskAuthor {
    TaskAuthor::parse(v.get("author").and_then(Value::as_str).unwrap_or_default())
}

/// Parses `{ data: Task.Comment[] }`.
pub fn parse_task_comments(v: &Value) -> Vec<TaskComment> {
    items(v)
        .iter()
        .filter_map(|c| {
            Some(TaskComment {
                id: string(c, "id")?,
                author: author(c),
                author_name: string(c, "authorName"),
                session_id: string(c, "sessionID"),
                body: c.get("body").and_then(Value::as_str).unwrap_or_default().to_owned(),
                created: created(c),
            })
        })
        .collect()
}

/// Parses `{ data: Task.Attachment[] }`.
pub fn parse_task_attachments(v: &Value) -> Vec<TaskAttachment> {
    items(v)
        .iter()
        .filter_map(|a| {
            Some(TaskAttachment {
                id: string(a, "id")?,
                blob_id: string(a, "blobID")?,
                name: string(a, "name").unwrap_or_default(),
                mime: string(a, "mime").unwrap_or_default(),
                size: a.get("size").and_then(Value::as_u64).unwrap_or(0),
                author: author(a),
                created: created(a),
            })
        })
        .collect()
}

/// How much Jev may approve on its own (`Task.Autonomy`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BoardAutonomy {
    #[default]
    Off,
    Cautious,
    Balanced,
    High,
}

impl BoardAutonomy {
    pub const ALL: [Self; 4] = [Self::Off, Self::Cautious, Self::Balanced, Self::High];

    pub fn parse(s: &str) -> Self {
        match s {
            "cautious" => Self::Cautious,
            "balanced" => Self::Balanced,
            "high" => Self::High,
            _ => Self::Off,
        }
    }

    pub const fn key(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Cautious => "cautious",
            Self::Balanced => "balanced",
            Self::High => "high",
        }
    }
}

/// The board's settings (`Task.Settings`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BoardSettings {
    /// The orchestrator's model, which runs the task's session and delegates each role; `None`
    /// uses the plan's.
    pub orchestrator_model: Option<ModelRef>,
    /// Each stage's model, in `TASK_STAGES` order; `None` keeps the previous stage's (the plan's
    /// `None` is the server's default).
    pub stage_models: [Option<ModelRef>; 4],
    pub describe_model: Option<ModelRef>,
    /// The model of the agent that keeps the wiki; `None` uses the plan's.
    pub wiki_model: Option<ModelRef>,
    pub autonomy: BoardAutonomy,
    pub auto_approve_plan: bool,
    pub auto_publish: bool,
    /// Whether a Jev key is saved; the key itself never comes back.
    pub jev_key: bool,
}

/// Parses `{ data: Task.Settings }`.
pub fn parse_board_settings(v: &Value) -> BoardSettings {
    let v = v.get("data").filter(|d| d.is_object()).unwrap_or(v);
    let model = |key: &str| v.get(key).filter(|m| m.is_object()).map(ModelRef::parse).filter(|m| !m.is_empty());
    let flag = |key: &str| v.get(key).and_then(Value::as_bool).unwrap_or(false);
    BoardSettings {
        orchestrator_model: model("orchestratorModel"),
        stage_models: TASK_STAGES.map(|stage| model(&format!("{}Model", stage.key()))),
        describe_model: model("describeModel"),
        wiki_model: model("wikiModel"),
        autonomy: BoardAutonomy::parse(v.get("autonomy").and_then(Value::as_str).unwrap_or_default()),
        auto_approve_plan: flag("autoApprovePlan"),
        auto_publish: flag("autoPublish"),
        jev_key: flag("jevKey"),
    }
}

/// A project's override of the board's role models (`Task.ProjectSettings`); `None` inherits the
/// board's global setting for that role.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ProjectSettings {
    pub project_id: String,
    pub orchestrator_model: Option<ModelRef>,
    /// Each stage's override, in `TASK_STAGES` order.
    pub stage_models: [Option<ModelRef>; 4],
    pub describe_model: Option<ModelRef>,
    pub wiki_model: Option<ModelRef>,
    /// The repository chosen for the project's issues.
    pub repository: Option<ProjectRepository>,
    /// The repository its `origin` remote points at, used when none is chosen.
    pub detected: Option<ProjectRepository>,
}

/// Parses `{ data: Task.ProjectSettings }` or the bare value.
pub fn parse_project_settings(v: &Value) -> ProjectSettings {
    let v = v.get("data").filter(|d| d.is_object()).unwrap_or(v);
    let model = |key: &str| v.get(key).filter(|m| m.is_object()).map(ModelRef::parse).filter(|m| !m.is_empty());
    ProjectSettings {
        project_id: v.get("projectID").and_then(Value::as_str).unwrap_or_default().to_owned(),
        orchestrator_model: model("orchestratorModel"),
        stage_models: TASK_STAGES.map(|stage| model(&format!("{}Model", stage.key()))),
        describe_model: model("describeModel"),
        wiki_model: model("wikiModel"),
        repository: v.get("repository").and_then(parse_project_repository),
        detected: v.get("detected").and_then(parse_project_repository),
    }
}

/// The wiki's settings (`Wiki.Settings`): whether Jev curates agents' proposals.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WikiSettings {
    pub auto_curate: bool,
}

/// Parses `{ data: Wiki.Settings }` or the bare value.
pub fn parse_wiki_settings(v: &Value) -> WikiSettings {
    let v = v.get("data").filter(|d| d.is_object()).unwrap_or(v);
    WikiSettings { auto_curate: v.get("autoCurate").and_then(Value::as_bool).unwrap_or(false) }
}

/// Parses one `Task.GitHostConnection`, unwrapping `{ data: ... }`.
pub fn parse_git_host_connection(v: &Value) -> Option<GitHostConnection> {
    let v = v.get("data").filter(|d| d.is_object()).unwrap_or(v);
    Some(GitHostConnection {
        id: string(v, "id")?,
        provider: string(v, "provider").as_deref().map(TaskHost::parse).unwrap_or_default(),
        name: string(v, "name").unwrap_or_default(),
        url: string(v, "url")?,
        username: string(v, "username").unwrap_or_default(),
    })
}

/// Parses `{ data: Task.GitHostConnection[] }` (or a bare array).
pub fn parse_git_host_connections(v: &Value) -> Vec<GitHostConnection> {
    items(v).iter().filter_map(parse_git_host_connection).collect()
}
