//! Board task endpoints (`/api/experimental/task*`, the fork's `packages/protocol/src/groups/task.ts`).

use serde_json::{Value, json};

use super::{Server, encode_component};
use crate::model::{self, BoardSettings, GitHostConnection, ModelRef, TaskAttachment, TaskComment, TaskHost, TaskInfo, TaskIssuePage, TaskKind, WikiSettings};
use crate::wire_error::{WireError, WireKind};

/// Outcome of listing tasks on a server that may not offer the board.
#[derive(Clone, Debug, PartialEq)]
pub enum TaskEndpoint<T> {
    Supported(T),
    Unsupported,
}

/// Whether `err` means the server has no `/api/experimental/task` routes.
pub fn is_task_endpoint_unsupported(err: &WireError) -> bool {
    matches!(err.kind, WireKind::Status { status: 404 | 405 | 501, .. })
}

/// Whether the project has no repository to import issues from, so the person must choose one.
pub fn is_task_repository_missing(err: &WireError) -> bool {
    matches!(&err.kind, WireKind::Status { tag: Some(tag), .. } if tag == "TaskRepositoryError")
}

/// A board task action that moves a task along its stages.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskAction {
    Start,
    Approve,
    Stop,
}

impl TaskAction {
    const fn path(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Approve => "approve",
            Self::Stop => "stop",
        }
    }
}

fn task_path(id: &str, rest: &str) -> String {
    format!("/api/experimental/task/{}{rest}", encode_component(id))
}

/// `Model.Ref` as the server reads it; an empty variant means the model's default effort.
pub fn model_json(m: &ModelRef) -> Value {
    let mut v = json!({ "providerID": m.provider, "id": m.id });
    if !m.variant.is_empty() {
        v["variant"] = Value::from(m.variant.as_str());
    }
    v
}

impl Server {
    /// `GET /api/experimental/task` (`experimental.task.list`).
    pub async fn list_tasks(&self) -> Result<TaskEndpoint<Vec<TaskInfo>>, WireError> {
        let decode = |bytes: &[u8]| {
            crate::json::from_slice::<Value>(bytes).map(|v| model::parse_tasks(&v)).map_err(|e| e.to_string())
        };
        match self.get_json_with("/api/experimental/task", decode).await {
            Ok(items) => Ok(TaskEndpoint::Supported(items)),
            Err(e) if is_task_endpoint_unsupported(&e) => Ok(TaskEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `POST /api/experimental/task` (`experimental.task.create`) in the registered `project`, or in the
    /// repository at `directory` for a server without projects.
    /// `kind` optionally classifies the task; `model` overrides the board's model for this task;
    /// `describe` has an agent write the functional description from `description` as notes.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_task(
        &self,
        project: Option<&str>,
        directory: &str,
        title: &str,
        description: &str,
        kind: Option<TaskKind>,
        model: Option<&ModelRef>,
        describe: bool,
    ) -> Result<Option<TaskInfo>, WireError> {
        let mut body = json!({ "title": title, "describe": describe });
        match project {
            Some(project) => body["project"] = Value::from(project),
            None => body["directory"] = Value::from(directory),
        }
        if !description.trim().is_empty() {
            body["description"] = Value::from(description);
        }
        if let Some(kind) = kind {
            body["kind"] = Value::from(kind.key());
        }
        if let Some(m) = model {
            body["model"] = model_json(m);
        }
        self.write("POST", "/api/experimental/task", Some(body)).await.map(|v| model::parse_task(&v))
    }

    /// `GET /api/experimental/task/:id`.
    pub async fn task(&self, id: &str) -> Result<Option<TaskInfo>, WireError> {
        self.get(&task_path(id, "")).await.map(|v| model::parse_task(&v))
    }

    /// `PATCH /api/experimental/task/:id`: a new title or description, the task's model
    /// (`Some(None)` goes back to the board's), and the task's kind (`Some(None)` clears it).
    pub async fn update_task(
        &self,
        id: &str,
        title: Option<&str>,
        description: Option<&str>,
        model: Option<Option<&ModelRef>>,
        kind: Option<Option<TaskKind>>,
    ) -> Result<Option<TaskInfo>, WireError> {
        let mut body = json!({});
        if let Some(title) = title {
            body["title"] = Value::from(title);
        }
        if let Some(description) = description {
            body["description"] = Value::from(description);
        }
        if let Some(model) = model {
            body["model"] = model.map(model_json).unwrap_or(Value::Null);
        }
        if let Some(kind) = kind {
            body["kind"] = kind.map(|k| Value::from(k.key())).unwrap_or(Value::Null);
        }
        self.write("PATCH", &task_path(id, ""), Some(body)).await.map(|v| model::parse_task(&v))
    }

    /// `POST /api/experimental/task/:id/describe`: an agent rewrites the description in the background.
    pub async fn describe_task(&self, id: &str) -> Result<Option<TaskInfo>, WireError> {
        self.write("POST", &task_path(id, "/describe"), None).await.map(|v| model::parse_task(&v))
    }

    pub async fn task_comments(&self, id: &str) -> Result<Vec<TaskComment>, WireError> {
        self.get(&task_path(id, "/comment")).await.map(|v| model::parse_task_comments(&v))
    }

    pub async fn add_task_comment(&self, id: &str, body: &str) -> Result<(), WireError> {
        self.write("POST", &task_path(id, "/comment"), Some(json!({ "body": body }))).await.map(|_| ())
    }

    pub async fn delete_task_comment(&self, id: &str, comment: &str) -> Result<(), WireError> {
        let path = task_path(id, &format!("/comment/{}", encode_component(comment)));
        self.write("DELETE", &path, None).await.map(|_| ())
    }

    pub async fn task_attachments(&self, id: &str) -> Result<Vec<TaskAttachment>, WireError> {
        self.get(&task_path(id, "/attachment")).await.map(|v| model::parse_task_attachments(&v))
    }

    /// Uploads `bytes` as a blob (`POST /api/experimental/blob`) and attaches it to the task.
    pub async fn attach_task_file(&self, id: &str, name: &str, mime: &str, bytes: Vec<u8>) -> Result<(), WireError> {
        let blob = self.upload_blob(name, bytes).await?;
        self.attach_blob(id, &blob, name, mime).await
    }

    /// Uploads `bytes` as a blob (`POST /api/experimental/blob`) and returns its id.
    pub async fn upload_blob(&self, name: &str, bytes: Vec<u8>) -> Result<String, WireError> {
        let path = format!("/api/experimental/blob?name={}", encode_component(name));
        let blob = self.write_raw("POST", &path, Some(bytes), Some(std::time::Duration::from_secs(120))).await?;
        Ok(blob["data"]["id"].as_str().unwrap_or_default().to_owned())
    }

    /// Attaches an uploaded blob to task `id`.
    pub async fn attach_blob(&self, id: &str, blob: &str, name: &str, mime: &str) -> Result<(), WireError> {
        let body = json!({ "blobID": blob, "name": name, "mime": mime });
        self.write("POST", &task_path(id, "/attachment"), Some(body)).await.map(|_| ())
    }

    pub async fn delete_task_attachment(&self, id: &str, attachment: &str) -> Result<(), WireError> {
        let path = task_path(id, &format!("/attachment/{}", encode_component(attachment)));
        self.write("DELETE", &path, None).await.map(|_| ())
    }

    /// An attachment's bytes (`GET /api/experimental/blob/:id/content`).
    pub async fn blob_bytes(&self, blob: &str) -> Result<Vec<u8>, WireError> {
        self.get_bytes(&format!("/api/experimental/blob/{}/content", encode_component(blob))).await
    }

    /// `GET /api/experimental/board/settings`.
    pub async fn board_settings(&self) -> Result<BoardSettings, WireError> {
        self.get("/api/experimental/board/settings").await.map(|v| model::parse_board_settings(&v))
    }

    /// `PATCH /api/experimental/board/settings` with the changed fields (`Task.SettingsInput`).
    pub async fn update_board_settings(&self, changes: Value) -> Result<BoardSettings, WireError> {
        self.write_within("PATCH", "/api/experimental/board/settings", Some(changes), std::time::Duration::from_secs(30))
            .await
            .map(|v| model::parse_board_settings(&v))
    }

    /// `GET /api/experimental/board/issue` (`experimental.task.issue.list`): a page, from 1, of the open
    /// issues of the repository at `directory`, one of the registered `project`'s, or of the project's
    /// task provider when `tracker`.
    #[allow(clippy::too_many_arguments)]
    pub async fn task_issues(&self, project: Option<&str>, directory: &str, tracker: bool, search: &str, label: Option<&str>, assigned: bool, page: u32) -> Result<TaskIssuePage, WireError> {
        let mut path = format!("/api/experimental/board/issue?directory={}&page={page}", encode_component(directory));
        if let Some(project) = project {
            path.push_str("&project=");
            path.push_str(&encode_component(project));
        }
        if !search.is_empty() {
            path.push_str("&search=");
            path.push_str(&encode_component(search));
        }
        if let Some(label) = label {
            path.push_str("&label=");
            path.push_str(&encode_component(label));
        }
        if assigned {
            path.push_str("&assigned=true");
        }
        if tracker {
            path.push_str("&tracker=true");
        }
        let value = self.get_json(&path, None, std::time::Duration::from_secs(45)).await?.0;
        model::parse_task_issues(&value).ok_or_else(|| WireError::new("GET", "/api/experimental/board/issue", WireKind::Shape("missing issues".into())))
    }

    /// `POST /api/experimental/board/issue/import` (`experimental.task.issue.import`): a task from issue
    /// `number` of the repository at `directory`, or of the task provider when `tracker`, with its comments and files; the server downloads them first, which can take minutes.
    pub async fn import_task_issue(&self, project: Option<&str>, directory: &str, tracker: bool, number: u64) -> Result<Option<TaskInfo>, WireError> {
        let mut body = json!({ "directory": directory, "number": number });
        if tracker {
            body["tracker"] = Value::from(true);
        }
        if let Some(project) = project {
            body["project"] = Value::from(project);
        }
        self.write_within("POST", "/api/experimental/board/issue/import", Some(body), std::time::Duration::from_secs(600))
            .await
            .map(|v| model::parse_task(&v))
    }

    /// `GET /api/experimental/wiki/settings` (`wiki.settings.get`).
    pub async fn wiki_settings(&self) -> Result<WikiSettings, WireError> {
        self.get("/api/experimental/wiki/settings").await.map(|v| model::parse_wiki_settings(&v))
    }

    /// `PATCH /api/experimental/wiki/settings` (`wiki.settings.update`): whether Jev curates proposals.
    pub async fn update_wiki_settings(&self, auto_curate: bool) -> Result<WikiSettings, WireError> {
        let body = json!({ "autoCurate": auto_curate });
        self.write("PATCH", "/api/experimental/wiki/settings", Some(body)).await.map(|v| model::parse_wiki_settings(&v))
    }

    /// `POST /api/experimental/task/:id/{start,approve,stop}`.
    pub async fn task_action(&self, id: &str, action: TaskAction) -> Result<Option<TaskInfo>, WireError> {
        self.task_action_run(id, action, None).await
    }

    /// Start a task in `run` (`orchestrated` or `direct`). Other actions ignore `run`.
    pub async fn task_action_run(&self, id: &str, action: TaskAction, run: Option<&str>) -> Result<Option<TaskInfo>, WireError> {
        let path = format!("/api/experimental/task/{}/{}", encode_component(id), action.path());
        let body = match (action, run) {
            (TaskAction::Start, Some(run)) => Some(json!({ "run": run })),
            (TaskAction::Start, None) => Some(json!({})),
            _ => None,
        };
        self.write("POST", &path, body).await.map(|v| model::parse_task(&v))
    }

    /// `DELETE /api/experimental/task/:id` (`experimental.task.delete`, 204).
    pub async fn delete_task(&self, id: &str) -> Result<(), WireError> {
        let path = format!("/api/experimental/task/{}", encode_component(id));
        self.write("DELETE", &path, None).await.map(|_| ())
    }

    /// `GET /api/experimental/board/git-host` (`experimental.task.gitHost.list`).
    pub async fn git_host_connections(&self) -> Result<Vec<GitHostConnection>, WireError> {
        self.get("/api/experimental/board/git-host").await.map(|v| model::parse_git_host_connections(&v))
    }

    /// `POST /api/experimental/board/git-host` (`experimental.task.gitHost.create`): tests the token
    /// against the GitHub, GitLab or Jira host before saving. Jira signs in with `email` and the token.
    pub async fn create_git_host_connection(&self, provider: TaskHost, name: &str, url: &str, email: Option<&str>, token: &str) -> Result<GitHostConnection, WireError> {
        let mut body = json!({ "provider": provider.key(), "name": name, "url": url, "token": token });
        if let Some(email) = email {
            body["email"] = Value::from(email);
        }
        let value = self
            .write_within("POST", "/api/experimental/board/git-host", Some(body), std::time::Duration::from_secs(30))
            .await?;
        model::parse_git_host_connection(&value)
            .ok_or_else(|| WireError::new("POST", "/api/experimental/board/git-host", WireKind::Shape("missing git host connection".into())))
    }

    /// `PATCH /api/experimental/board/git-host/:id` (`experimental.task.gitHost.update`): renames the
    /// connection or replaces its token after verifying it.
    pub async fn update_git_host_connection(&self, id: &str, changes: Value) -> Result<GitHostConnection, WireError> {
        let path = format!("/api/experimental/board/git-host/{}", encode_component(id));
        let value = self.write_within("PATCH", &path, Some(changes), std::time::Duration::from_secs(30)).await?;
        model::parse_git_host_connection(&value)
            .ok_or_else(|| WireError::new("PATCH", &path, WireKind::Shape("missing git host connection".into())))
    }

    /// `DELETE /api/experimental/board/git-host/:id` (`experimental.task.gitHost.delete`, 204).
    pub async fn delete_git_host_connection(&self, id: &str) -> Result<(), WireError> {
        let path = format!("/api/experimental/board/git-host/{}", encode_component(id));
        self.write("DELETE", &path, None).await.map(|_| ())
    }
}
