//! Board task endpoints (`/api/experimental/task*`, the fork's `packages/protocol/src/groups/task.ts`).

use serde_json::{Value, json};

use super::{Server, encode_component};
use crate::model::{self, TaskInfo};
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

    /// `POST /api/experimental/task` (`experimental.task.create`) in the project owning `directory`,
    /// running every stage with `model` (`"providerID/modelID"`) when given.
    pub async fn create_task(
        &self,
        directory: &str,
        title: &str,
        description: &str,
        model: Option<(&str, &str)>,
    ) -> Result<Option<TaskInfo>, WireError> {
        let mut body = json!({ "directory": directory, "title": title });
        if !description.trim().is_empty() {
            body["description"] = Value::from(description);
        }
        if let Some((provider, id)) = model {
            body["model"] = json!({ "providerID": provider, "id": id });
        }
        self.write("POST", "/api/experimental/task", Some(body)).await.map(|v| model::parse_task(&v))
    }

    /// `POST /api/experimental/task/:id/{start,approve,stop}`.
    pub async fn task_action(&self, id: &str, action: TaskAction) -> Result<Option<TaskInfo>, WireError> {
        let path = format!("/api/experimental/task/{}/{}", encode_component(id), action.path());
        self.write("POST", &path, None).await.map(|v| model::parse_task(&v))
    }

    /// `DELETE /api/experimental/task/:id` (`experimental.task.delete`, 204).
    pub async fn delete_task(&self, id: &str) -> Result<(), WireError> {
        let path = format!("/api/experimental/task/{}", encode_component(id));
        self.write("DELETE", &path, None).await.map(|_| ())
    }
}
