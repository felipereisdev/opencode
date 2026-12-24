//! Projects scenes with demo projects, so the page and its form can be checked with
//! `--scene projects --snap`.

use opencode_kit::model::{GitHostConnection, ProjectRepository, RegisteredProject, RegisteredProjectModels, RegisteredRepository, RepositoryInspection, TaskHost};
use rune::TextEdit;

use crate::surfaces::board::{BOARD_STATE, git_hosts};
use crate::{App, Route};

use super::form::{Event, Form, step};
use super::source::Fetch;
use super::{PROJECTS_STATE, State, state};

fn repository(directory: &str, base: Option<&str>, source: Option<(&str, &str)>) -> RegisteredRepository {
    RegisteredRepository {
        directory: directory.to_owned(),
        project_id: format!("prj_{directory}"),
        name: opencode_feature_projects::folder_name(directory),
        base: base.map(str::to_owned),
        source: source.map(|(connection, project)| ProjectRepository { connection_id: connection.to_owned(), project: project.to_owned() }),
    }
}

fn project(id: &str, name: &str, description: &str, repositories: Vec<RegisteredRepository>) -> RegisteredProject {
    RegisteredProject {
        id: id.to_owned(),
        name: name.to_owned(),
        description: description.to_owned(),
        repositories,
        tracker: None,
        models: RegisteredProjectModels::default(),
    }
}

/// Registers the demo projects and saves two git hosts and a Jira, leaving the page as it is.
pub(in crate::surfaces) fn register(s: &mut App) {
    let server = crate::servers::runtime::active(s).clone();
    let mut projects = vec![
        project(
            "rpj_lumen",
            "Lumen",
            "Invoicing for small teams: the HTTP API, the dashboard customers use, and the Terraform that runs both.",
            vec![
                repository("/workspace/lumen-api", Some("main"), None),
                repository("/workspace/lumen-web", Some("develop"), Some(("ghc_2", "platform/lumen/web"))),
                repository("/workspace/lumen-infra", Some("main"), None),
            ],
        ),
        project("rpj_docs", "Handbook", "", vec![repository("/workspace/handbook", Some("main"), None)]),
        project("rpj_notes", "Notes", "", vec![repository("/workspace/personal/notes-and-drafts", None, None)]),
    ];
    projects[0].tracker = Some(ProjectRepository { connection_id: "ghc_3".to_owned(), project: "LUM".to_owned() });
    crate::session::meta::flags::set_fixture(s, None, crate::surfaces::board::import::FLAG, true);
    *state(s) = State { server: Some(server), fetch: Fetch::Loaded, projects, ..State::default() };
    state(s).next_poll.set(f64::MAX);
    let host = |id: &str, provider, name: &str, url: &str| GitHostConnection {
        id: id.to_owned(),
        provider,
        name: name.to_owned(),
        url: url.to_owned(),
        username: "octocat".to_owned(),
    };
    s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts.load = git_hosts::Load::Loaded(vec![
        host("ghc_1", TaskHost::GitHub, "GitHub", "https://github.com"),
        host("ghc_2", TaskHost::GitLab, "Work GitLab", "https://git.corp.example"),
        host("ghc_3", TaskHost::Jira, "Acme Jira", "https://acme.atlassian.net"),
    ]);
}

pub(in crate::surfaces) fn setup_default(s: &mut App) {
    crate::scenes::open_scene(s);
    s.finish_stream();
    crate::scenes::side_tabs(s);
    *s.route = Route::Projects;
    register(s);
}

fn setup_fetch(s: &mut App, fetch: Fetch) {
    setup_default(s);
    let st = state(s);
    st.projects.clear();
    st.fetch = fetch;
}

pub(in crate::surfaces) fn setup_empty(s: &mut App) {
    setup_fetch(s, Fetch::Loaded);
}

pub(in crate::surfaces) fn setup_loading(s: &mut App) {
    setup_fetch(s, Fetch::Pending);
}

pub(in crate::surfaces) fn setup_failed(s: &mut App) {
    setup_fetch(s, Fetch::Failed("Could not reach the server. Check the address, VPN connection, or network settings.".to_owned()));
}

pub(in crate::surfaces) fn setup_delete(s: &mut App) {
    setup_default(s);
    state(s).confirm_delete = Some("rpj_lumen".to_owned());
}

pub(in crate::surfaces) fn setup_new(s: &mut App) {
    setup_default(s);
    state(s).form = Some(Box::new(Form::new()));
}

fn found(directory: &str, git: bool, detected: Option<&str>) -> RepositoryInspection {
    let branches = ["main", "develop", "release/2026.4", "feat/invoice-export", "feat/rate-limits", "fix/webhook-retries", "fix/checkout-flake", "chore/deps", "docs/api"];
    RepositoryInspection {
        directory: directory.to_owned(),
        project_id: format!("prj_{directory}"),
        name: opencode_feature_projects::folder_name(directory),
        git,
        branches: if git { branches.map(str::to_owned).to_vec() } else { Vec::new() },
        base: git.then(|| "main".to_owned()),
        detected: detected.map(|project| ProjectRepository { connection_id: "ghc_1".to_owned(), project: project.to_owned() }),
    }
}

/// A form with a repository found on GitHub, one on another host, one without git and one being read.
fn filled(s: &mut App) {
    setup_new(s);
    let Some(form) = s.kernel.slots.get_mut(&PROJECTS_STATE).form.as_deref_mut() else { return };
    form.name = TextEdit::new("Lumen");
    form.description = TextEdit::new("Invoicing for small teams: the HTTP API, the dashboard customers use, and the Terraform that runs both.");
    let folders = [
        ("/workspace/lumen-api", true, Some("acme/lumen-api")),
        ("/workspace/lumen-web", true, None),
        ("/workspace/personal/notes-and-drafts", false, None),
    ];
    for (key, (directory, git, detected)) in (0..).zip(folders) {
        step(form, Event::Picked(directory.to_owned()));
        step(form, Event::Inspected { key, res: Ok(found(directory, git, detected)) });
    }
    step(form, Event::ChooseSource { key: 1, connection: "ghc_2".to_owned() });
    *form.source_mut(1) = TextEdit::new("platform/lumen/web");
}

pub(in crate::surfaces) fn setup_new_filled(s: &mut App) {
    filled(s);
    if let Some(form) = state(s).form.as_deref_mut() {
        step(form, Event::Picked("/workspace/lumen-infra".to_owned()));
    }
}

pub(in crate::surfaces) fn setup_refused(s: &mut App) {
    filled(s);
    if let Some(form) = state(s).form.as_deref_mut() {
        step(form, Event::Remove(2));
        step(form, Event::Saved(Err("A project named Lumen already exists.".to_owned())));
    }
}

pub(in crate::surfaces) fn setup_edit(s: &mut App) {
    setup_default(s);
    let project = state(s).projects[0].clone();
    let (mut form, _) = Form::edit(&project);
    step(&mut form, Event::Inspected { key: 0, res: Ok(found("/workspace/lumen-api", true, Some("acme/lumen-api"))) });
    step(&mut form, Event::Inspected { key: 1, res: Ok(found("/workspace/lumen-web", true, Some("acme/lumen-web"))) });
    step(&mut form, Event::Inspected { key: 2, res: Err("The folder /workspace/lumen-infra does not exist.".to_owned()) });
    state(s).form = Some(Box::new(form));
}

/// A project with one repository whose issues are in Jira.
pub(in crate::surfaces) fn setup_tracker(s: &mut App) {
    setup_default(s);
    let mut project = state(s).projects[1].clone();
    project.tracker = Some(ProjectRepository { connection_id: "ghc_3".to_owned(), project: "DOCS".to_owned() });
    let (mut form, _) = Form::edit(&project);
    step(&mut form, Event::Inspected { key: 0, res: Ok(found("/workspace/handbook", true, Some("acme/handbook"))) });
    state(s).form = Some(Box::new(form));
}
