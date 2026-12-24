//! Issues of GitHub, GitLab and Jira, imported as board tasks.

use serde_json::Value;

use super::{TaskHost, string};

/// Where a project's issues are imported from: a saved connection, and the repository or the Jira
/// project there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectRepository {
    pub connection_id: String,
    /// Such as `owner/repo`, or `ABC` on Jira.
    pub project: String,
}

/// The issue a task was imported from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskSource {
    pub host: TaskHost,
    /// The repository's path on its host, such as `owner/repo`, or the Jira project's key.
    pub project: String,
    pub number: u64,
    pub url: String,
}

impl TaskSource {
    /// Such as `owner/repo#12` or `ABC-12`.
    pub fn reference(&self) -> String {
        let issue = self.host.issue(&self.project, self.number);
        if self.host.is_jira() { issue } else { format!("{}{issue}", self.project) }
    }
}

/// An open issue, as the import dialog lists it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskIssue {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub labels: Vec<String>,
    pub author: Option<String>,
    pub comments: u64,
    /// The task it was already imported to.
    pub task_id: Option<String>,
}

/// One page of the open issues of a repository or Jira project.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TaskIssuePage {
    pub host: TaskHost,
    pub project: String,
    pub issues: Vec<TaskIssue>,
    /// The repository's labels; only the first page carries them.
    pub labels: Vec<String>,
    pub more: bool,
}

/// Parses `Task.Source`.
pub(super) fn parse_task_source(v: &Value) -> Option<TaskSource> {
    Some(TaskSource {
        host: string(v, "host").as_deref().map(TaskHost::parse)?,
        project: string(v, "project")?,
        number: v.get("number").and_then(Value::as_u64)?,
        url: string(v, "url")?,
    })
}

/// Parses `Task.ProjectRepository`.
pub(in crate::model) fn parse_project_repository(v: &Value) -> Option<ProjectRepository> {
    Some(ProjectRepository { connection_id: string(v, "connectionID")?, project: string(v, "project")? })
}

/// Parses `{ data: Task.IssuePage }`.
pub fn parse_task_issues(v: &Value) -> Option<TaskIssuePage> {
    let v = v.get("data").filter(|d| d.is_object()).unwrap_or(v);
    let words = |v: &Value| v.as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default();
    Some(TaskIssuePage {
        host: string(v, "host").as_deref().map(TaskHost::parse)?,
        project: string(v, "project")?,
        issues: v["issues"]
            .as_array()?
            .iter()
            .filter_map(|issue| {
                Some(TaskIssue {
                    number: issue.get("number").and_then(Value::as_u64)?,
                    title: string(issue, "title").unwrap_or_default(),
                    url: string(issue, "url").unwrap_or_default(),
                    labels: words(&issue["labels"]),
                    author: string(issue, "author"),
                    comments: issue.get("comments").and_then(Value::as_u64).unwrap_or(0),
                    task_id: string(issue, "taskID"),
                })
            })
            .collect(),
        labels: words(&v["labels"]),
        more: v.get("more").and_then(Value::as_bool).unwrap_or(false),
    })
}
