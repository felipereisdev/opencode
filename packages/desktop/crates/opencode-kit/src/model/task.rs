//! Board tasks from the fork's `/api/experimental/task` routes (`packages/schema/src/task.ts`):
//! a task runs plan → implement → review → QA in one Session on its own worktree branch.

use serde_json::{Map, Value};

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

#[derive(Clone, Debug, PartialEq)]
pub struct TaskInfo {
    pub id: String,
    pub project_id: String,
    pub directory: String,
    pub title: String,
    pub description: Option<String>,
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
    pub error: Option<String>,
    pub updated: i64,
}

impl TaskInfo {
    /// Stages that succeeded, for the trail's "n/4" count.
    pub fn done_stages(&self) -> usize {
        self.stages.iter().filter(|s| **s == TaskStageState::Succeeded).count()
    }
}

fn string(v: &Value, key: &str) -> Option<String> {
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
        error: string(v, "error"),
        updated: v.get("time").and_then(|t| t.get("updated")).and_then(Value::as_i64).unwrap_or(0),
    })
}

/// Parses `{ data: Task.Info[] }` (or a bare array).
pub fn parse_tasks(v: &Value) -> Vec<TaskInfo> {
    let items = v.get("data").and_then(Value::as_array).or_else(|| v.as_array());
    items.map(|arr| arr.iter().filter_map(parse_task).collect()).unwrap_or_default()
}
