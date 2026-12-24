//! The registered projects' endpoints (`/api/experimental/registered-project*`, the fork's
//! `packages/protocol/src/groups/registered-project.ts`).

use std::time::Duration;

use serde_json::{Value, json};

use crate::client::{Server, TaskEndpoint, encode_component, is_task_endpoint_unsupported};
use crate::model::{self, ProjectRepository, RegisteredProject, RepositoryInspection};
use crate::wire_error::{WireError, WireKind};

const PATH: &str = "/api/experimental/registered-project";

/// Saving a repository chosen on a git host reads it there first.
const SAVE_WITHIN: Duration = Duration::from_secs(45);

/// A repository as the server reads it. A `source` of `Some(None)` goes back to the one `origin`
/// points at; `None` keeps the saved one, and with it a repository whose folder is away.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepositoryInput {
    pub directory: String,
    pub base: Option<String>,
    pub source: Option<Option<ProjectRepository>>,
}

fn source_json(source: Option<&ProjectRepository>) -> Value {
    source.map_or(Value::Null, |s| json!({ "connectionID": s.connection_id, "project": s.project }))
}

impl RepositoryInput {
    fn json(&self) -> Value {
        let mut v = json!({ "directory": self.directory });
        if let Some(source) = &self.source {
            v["source"] = source_json(source.as_ref());
        }
        if let Some(base) = &self.base {
            v["base"] = Value::from(base.as_str());
        }
        v
    }
}

/// What a project's form saves.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RegisteredProjectInput {
    pub name: String,
    pub description: String,
    pub repositories: Vec<RepositoryInput>,
    /// `Some(None)` unlinks the task provider; `None` keeps the one saved.
    pub tracker: Option<Option<ProjectRepository>>,
}

impl RegisteredProjectInput {
    fn json(&self) -> Value {
        let mut v = json!({
            "name": self.name,
            "description": self.description,
            "repositories": self.repositories.iter().map(RepositoryInput::json).collect::<Vec<_>>(),
        });
        if let Some(tracker) = &self.tracker {
            v["tracker"] = source_json(tracker.as_ref());
        }
        v
    }
}

fn saved(method: &'static str, path: &str, value: &Value) -> Result<RegisteredProject, WireError> {
    model::parse_registered_project(value).ok_or_else(|| WireError::new(method, path, WireKind::Shape("missing project".into())))
}

impl Server {
    /// `GET /api/experimental/registered-project` (`experimental.registeredProject.list`).
    pub async fn registered_projects(&self) -> Result<TaskEndpoint<Vec<RegisteredProject>>, WireError> {
        let decode = |bytes: &[u8]| {
            crate::json::from_slice::<Value>(bytes).map(|v| model::parse_registered_projects(&v)).map_err(|e| e.to_string())
        };
        match self.get_json_with(PATH, decode).await {
            Ok(items) => Ok(TaskEndpoint::Supported(items)),
            Err(e) if is_task_endpoint_unsupported(&e) => Ok(TaskEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `GET /api/experimental/registered-project/inspect`: what `directory` holds, its branches included.
    pub async fn inspect_repository(&self, directory: &str) -> Result<RepositoryInspection, WireError> {
        let path = format!("{PATH}/inspect?directory={}", encode_component(directory));
        let value = self.get_json(&path, None, Duration::from_secs(30)).await?.0;
        model::parse_repository_inspection(&value).ok_or_else(|| WireError::new("GET", PATH, WireKind::Shape("missing inspection".into())))
    }

    /// `POST /api/experimental/registered-project`. An empty name takes the first repository's folder.
    pub async fn create_registered_project(&self, input: &RegisteredProjectInput) -> Result<RegisteredProject, WireError> {
        let value = self.write_within("POST", PATH, Some(input.json()), SAVE_WITHIN).await?;
        saved("POST", PATH, &value)
    }

    /// `PATCH /api/experimental/registered-project/:id` with the whole form.
    pub async fn update_registered_project(&self, id: &str, input: &RegisteredProjectInput) -> Result<RegisteredProject, WireError> {
        self.patch_registered_project(id, input.json()).await
    }

    /// `PATCH /api/experimental/registered-project/:id` with the changed fields
    /// (`RegisteredProject.UpdateInput`); a `null` model goes back to the board's.
    pub async fn patch_registered_project(&self, id: &str, changes: Value) -> Result<RegisteredProject, WireError> {
        let path = format!("{PATH}/{}", encode_component(id));
        let value = self.write_within("PATCH", &path, Some(changes), SAVE_WITHIN).await?;
        saved("PATCH", &path, &value)
    }

    /// `DELETE /api/experimental/registered-project/:id` (204). Its folders and tasks stay.
    pub async fn delete_registered_project(&self, id: &str) -> Result<(), WireError> {
        self.write("DELETE", &format!("{PATH}/{}", encode_component(id)), None).await.map(|_| ())
    }
}
