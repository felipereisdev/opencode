//! The projects a person registered: a name and the repositories that make each one up
//! (`packages/schema/src/registered-project.ts`). [`super::Project`] is something else: one checkout.

use serde_json::Value;

use super::ModelRef;
use super::task::{TASK_STAGES, string};
use super::task::issue::{ProjectRepository, parse_project_repository};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RegisteredRepository {
    /// The checkout's root.
    pub directory: String,
    /// The [`super::Project`] the checkout belongs to.
    pub project_id: String,
    /// Its folder's name, unique in the project.
    pub name: String,
    /// The branch tasks start from; `None` when the folder has no git repository.
    pub base: Option<String>,
    /// The repository chosen on a saved git host; `None` uses the one `origin` points at.
    pub source: Option<ProjectRepository>,
}

/// The project's own models, each overriding the board's for that role.
impl RegisteredRepository {
    /// Whether it is the server's project `id`, or the folder itself: folders without git share one id.
    pub fn is(&self, id: &str, directory: &str) -> bool {
        self.project_id == id || crate::path::same(crate::path::trim(&self.directory), crate::path::trim(directory))
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct RegisteredProjectModels {
    pub orchestrator: Option<ModelRef>,
    /// Each stage's override, in `TASK_STAGES` order.
    pub stages: [Option<ModelRef>; 4],
    pub describe: Option<ModelRef>,
    pub wiki: Option<ModelRef>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct RegisteredProject {
    pub id: String,
    pub name: String,
    /// What the project is, for the agents that work on its tasks.
    pub description: String,
    pub repositories: Vec<RegisteredRepository>,
    /// Its task provider: where its issues can also be imported from.
    pub tracker: Option<ProjectRepository>,
    pub models: RegisteredProjectModels,
}

/// What a folder holds, to register it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepositoryInspection {
    /// The checkout's root, or the folder itself without a git repository.
    pub directory: String,
    pub project_id: String,
    pub name: String,
    /// Whether it is a git repository. Tasks need one.
    pub git: bool,
    /// Its branches, the suggested one first.
    pub branches: Vec<String>,
    pub base: Option<String>,
    /// The repository `origin` points at, when its host is saved.
    pub detected: Option<ProjectRepository>,
}

fn data(v: &Value) -> &Value {
    v.get("data").filter(|d| d.is_object()).unwrap_or(v)
}

fn parse_repository(v: &Value) -> Option<RegisteredRepository> {
    Some(RegisteredRepository {
        directory: string(v, "directory")?,
        project_id: string(v, "projectID").unwrap_or_default(),
        name: string(v, "name").unwrap_or_default(),
        base: string(v, "base"),
        source: v.get("source").and_then(parse_project_repository),
    })
}

/// Parses one `RegisteredProject.Info`, unwrapping `{ data: ... }`.
pub fn parse_registered_project(v: &Value) -> Option<RegisteredProject> {
    let v = data(v);
    let models = &v["models"];
    let model = |key: &str| models.get(key).filter(|m| m.is_object()).map(ModelRef::parse).filter(|m| !m.is_empty());
    Some(RegisteredProject {
        id: string(v, "id")?,
        name: string(v, "name").unwrap_or_default(),
        description: string(v, "description").unwrap_or_default(),
        repositories: v["repositories"].as_array()?.iter().filter_map(parse_repository).collect(),
        tracker: v.get("tracker").and_then(parse_project_repository),
        models: RegisteredProjectModels {
            orchestrator: model("orchestratorModel"),
            stages: TASK_STAGES.map(|stage| model(&format!("{}Model", stage.key()))),
            describe: model("describeModel"),
            wiki: model("wikiModel"),
        },
    })
}

/// Parses `{ data: RegisteredProject.Info[] }`.
pub fn parse_registered_projects(v: &Value) -> Vec<RegisteredProject> {
    v["data"].as_array().map(|list| list.iter().filter_map(parse_registered_project).collect()).unwrap_or_default()
}

/// Parses `{ data: RegisteredProject.Inspection }`.
pub fn parse_repository_inspection(v: &Value) -> Option<RepositoryInspection> {
    let v = data(v);
    Some(RepositoryInspection {
        directory: string(v, "directory")?,
        project_id: string(v, "projectID").unwrap_or_default(),
        name: string(v, "name").unwrap_or_default(),
        git: v.get("git").and_then(Value::as_bool).unwrap_or(false),
        branches: v["branches"]
            .as_array()
            .map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default(),
        base: string(v, "base"),
        detected: v.get("detected").and_then(parse_project_repository),
    })
}
