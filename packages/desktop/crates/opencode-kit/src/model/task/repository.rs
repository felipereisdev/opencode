//! The repositories a board task works in, with the branch and the pull request it has in each.

use serde_json::Value;

use super::{TaskHost, string};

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

/// The pull or merge request a task opened in one repository.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TaskPull {
    pub url: String,
    pub number: Option<u64>,
    /// It opened as a draft: QA reported a blocker, or Jev doubted it.
    pub draft: bool,
    /// The forge hosting it. Absent on the wire means GitHub.
    pub host: TaskHost,
    /// Its watched state (`None` when it is not watched).
    pub state: Option<TaskPullRequestState>,
    pub checks: Option<TaskPullRequestChecks>,
    pub changes_requested: bool,
    pub checked_at: Option<i64>,
    pub needs_attention: bool,
}

impl TaskPull {
    pub const fn open(&self) -> bool {
        matches!(self.state, Some(TaskPullRequestState::Open))
    }

    /// How its host writes it, such as `#12` or `!12`.
    pub fn reference(&self) -> Option<String> {
        let number = self.number?;
        Some(if self.host.is_gitlab() { format!("!{number}") } else { format!("#{number}") })
    }
}

/// One of the project's repositories, as a task sees it (`Task.Repository`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TaskRepository {
    pub name: String,
    pub directory: String,
    pub project_id: String,
    /// The branch the task starts from.
    pub base: Option<String>,
    /// The task's own branch, once it started there.
    pub branch: Option<String>,
    pub worktree: Option<String>,
    /// Whether the plan works in it; `None` until the plan says.
    pub selected: Option<bool>,
    pub pull: Option<TaskPull>,
}

fn parse_pull(v: &Value) -> Option<TaskPull> {
    let flag = |key: &str| v.get(key).and_then(Value::as_bool).unwrap_or(false);
    let word = |key: &str| v.get(key).and_then(Value::as_str);
    Some(TaskPull {
        url: string(v, "url")?,
        number: v.get("number").and_then(Value::as_u64),
        draft: flag("draft"),
        host: word("host").map(TaskHost::parse).unwrap_or_default(),
        state: word("state").and_then(TaskPullRequestState::parse),
        checks: word("checks").and_then(TaskPullRequestChecks::parse),
        changes_requested: flag("changesRequested"),
        checked_at: v.get("checkedAt").and_then(Value::as_i64),
        needs_attention: flag("needsAttention"),
    })
}

/// Parses `Task.Repository`.
pub(super) fn parse_task_repository(v: &Value) -> Option<TaskRepository> {
    Some(TaskRepository {
        name: string(v, "name")?,
        directory: string(v, "directory")?,
        project_id: string(v, "projectID").unwrap_or_default(),
        base: string(v, "base"),
        branch: string(v, "branch"),
        worktree: string(v, "worktree"),
        selected: v.get("selected").and_then(Value::as_bool),
        pull: v.get("pullRequest").and_then(parse_pull),
    })
}
