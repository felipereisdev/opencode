//! The projects registered on the server: each is a name and one or more repositories, which this
//! client knows as checkouts (`Project`). Lists show the registered project; what a session,
//! worktree or setting belongs to is still one of its checkouts.

use opencode_kit::model::Project;

use crate::host::ProjectsHost;
use crate::{unique_projects, used_projects};

/// A project registered on the server, as the menus need it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Registered {
    pub id: String,
    pub name: String,
    /// The project ID of each of its repositories' checkouts, in its own order.
    pub checkouts: Vec<String>,
}

impl Registered {
    pub(crate) fn has(&self, project: &str) -> bool {
        self.checkouts.iter().any(|id| id == project)
    }
}

/// One row of a menu that offers whole projects, whatever number of repositories they have.
pub struct Offered<'a> {
    pub id: &'a str,
    pub name: &'a str,
    /// Its checkouts on this server, never empty; a session on the project starts in the first.
    pub checkouts: Vec<&'a Project>,
}

/// [`used_projects`] by registered project, the one with the most recently active checkout first.
/// On a server without a registry each checkout is a project.
pub fn offered_projects(host: &dyn ProjectsHost) -> Vec<Offered<'_>> {
    let used = used_projects(host);
    let Some(registered) = &*host.project_state().registered else {
        return used.into_iter().map(|p| Offered { id: &p.id, name: &p.name, checkouts: vec![p] }).collect();
    };
    let mut offered: Vec<(usize, Offered<'_>)> = registered
        .iter()
        .filter_map(|r| {
            let latest = used.iter().position(|p| r.has(&p.id))?;
            let checkouts = r.checkouts.iter().filter_map(|id| used.iter().copied().find(|p| p.id == *id)).collect();
            Some((latest, Offered { id: &r.id, name: &r.name, checkouts }))
        })
        .collect();
    offered.sort_by_key(|(latest, _)| *latest);
    offered.into_iter().map(|(_, project)| project).collect()
}

/// The registered project that checkout `project` is part of: the first one when several have it.
pub fn registered_with<'a>(host: &'a dyn ProjectsHost, project: &str) -> Option<&'a Registered> {
    host.project_state().registered.as_ref()?.iter().find(|r| r.has(project))
}

/// [`offered_projects`] for a list that draws each row as a `Project`: its first checkout, under
/// the registered project's name.
pub fn project_rows(host: &dyn ProjectsHost) -> Vec<Project> {
    offered_projects(host)
        .into_iter()
        .filter_map(|offered| {
            let mut row = (*offered.checkouts.first()?).clone();
            row.name = offered.name.to_owned();
            if offered.checkouts.len() > 1 {
                // One repository's picture doesn't stand for all of them: the name's letter does.
                row.icon = Default::default();
            }
            Some(row)
        })
        .collect()
}

/// The registered project of several repositories that `project` is one of.
fn several<'a>(host: &'a dyn ProjectsHost, project: &str) -> Option<&'a Registered> {
    registered_with(host, project).filter(|r| r.checkouts.len() > 1)
}

/// Whether `project` is one of several repositories of a registered project.
pub fn is_one_of_several(host: &dyn ProjectsHost, project: &str) -> bool {
    several(host, project).is_some()
}

/// How a row names the project that has checkout `project`: the registered project's name, and
/// the checkout whose picture to show, which one of several has none.
pub fn shown<'a>(host: &'a dyn ProjectsHost, project: &'a Project) -> (Option<&'a Project>, &'a str) {
    match registered_with(host, &project.id) {
        Some(r) => ((r.checkouts.len() == 1).then_some(project), &r.name),
        None => (Some(project), &project.name),
    }
}

/// Every checkout of the project that has checkout `project`, that one included.
pub fn checkouts_with<'a>(host: &'a dyn ProjectsHost, project: &'a Project) -> Vec<&'a Project> {
    let Some(r) = several(host, &project.id) else { return vec![project] };
    let all = unique_projects(host);
    let mut out: Vec<&Project> = r.checkouts.iter().filter_map(|id| all.iter().copied().find(|p| p.id == *id)).collect();
    if !out.iter().any(|p| p.id == project.id) {
        out.push(project);
    }
    out
}

/// The checkout that stands for the project `project` is part of: the first, as its rows have it.
pub fn leading_checkout<'a>(host: &'a dyn ProjectsHost, project: &'a Project) -> &'a Project {
    checkouts_with(host, project).first().copied().unwrap_or(project)
}

/// Whether `a` and `b` are the same checkout or two of one registered project.
pub fn same_project(host: &dyn ProjectsHost, a: &Project, b: &Project) -> bool {
    opencode_servers::home::same_directory_key(&a.directory) == opencode_servers::home::same_directory_key(&b.directory)
        || several(host, &a.id).is_some_and(|r| r.has(&b.id))
}

/// The checkout a list groups the sessions of checkout `project` under, and the group's name. Of
/// several it is the first that isn't `closed`: the project is open while one of them is.
pub fn session_group<'a>(registered: &'a [Registered], closed: &[String], project: &str) -> Option<(&'a str, &'a str)> {
    let r = registered.iter().find(|r| r.has(project))?;
    let lead = r.checkouts.iter().find(|id| !closed.contains(id)).or(r.checkouts.first())?;
    Some((lead, &r.name))
}

/// The name of the folder `dir` is in, when it is one that `Server::create_worktree` made for a
/// whole registered project (`<data>/worktree/project/<project>/<name>`).
pub fn project_folder_name(dir: &str) -> Option<&str> {
    let mut segments = dir.split(opencode_kit::path::SEPARATORS).skip_while(|s| *s != "worktree").skip(1);
    if segments.next() != Some("project") || !segments.next()?.starts_with("rpj_") {
        return None;
    }
    segments.next().filter(|name| !name.is_empty())
}

/// What `Server::create_worktree` makes a new worktree of, for a session on checkout `project`:
/// the checkout, or the whole registered project when it has several.
pub fn worktree_source<'a>(host: &'a dyn ProjectsHost, project: &'a str) -> &'a str {
    several(host, project).map_or(project, |r| &r.id)
}
