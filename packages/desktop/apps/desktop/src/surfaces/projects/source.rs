//! The registered projects against the active server, off the UI thread: the list, which feeds every
//! project menu, a folder's branches, and saving and removing a project.

use std::sync::Mutex;

use opencode_feature_projects::{ProjectsHost, Registered};
use opencode_kit::async_task::BoxFuture;
use opencode_kit::client::{Server, TaskEndpoint};
use opencode_kit::model::RegisteredProject;
use opencode_kit::registered_projects::{RegisteredProjectInput, RepositoryInput};
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::WireError;
use rune::{Tracked, Tx};
use serde_json::Value;

use crate::surfaces::board::source as board;
use crate::{App, Route};

use super::form::{Effect, Event};
use super::{FORM_OVERLAY_ID, PROJECTS_STATE, State, dispatch, state};

/// Seconds between lists while a page shows projects, and while none does.
const NEAR_INTERVAL: f64 = 5.0;
const FAR_INTERVAL: f64 = 60.0;

/// Where the active server's list stands. A list read again keeps the last one shown.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Fetch {
    #[default]
    Idle,
    Pending,
    Loaded,
    /// The server registers no projects.
    Unsupported,
    Failed(String),
}

/// Servers whose first projects were already made from the ones the app used, in any window.
static SEEDED: Mutex<Vec<ServerKey>> = Mutex::new(Vec::new());

/// Whether this is the first claim on `server`'s first projects.
fn claim_seed(server: &ServerKey) -> bool {
    let mut seeded = SEEDED.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let first = !seeded.contains(server);
    if first {
        seeded.push(server.clone());
    }
    first
}

/// Runs `work` and hands its answer to `then`, unless the window moved to another server meanwhile.
fn ask<T: Send + 'static>(
    s: &App,
    name: &str,
    work: BoxFuture<'static, T>,
    then: impl FnOnce(&mut App, T, &mut Tx) + Send + 'static,
) -> bool {
    let (deliver, asked_of) = (s.deliverer(), crate::servers::runtime::active(s).clone());
    opencode_kit::async_task::spawn_async(name, async move {
        let res = work.await;
        deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
            if *crate::servers::runtime::active(s) == asked_of {
                then(s, res, tx);
            }
        }));
    })
    .is_ok()
}

/// Reads the list when it is due: soon where a page shows projects, else now and then, so the
/// menus learn of a project added elsewhere.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let Some(server) = board::server(s) else { return false };
    let active = crate::servers::runtime::active(s).clone();
    // The first projects are made from the ones the app used, which it knows once the server's own
    // list is in.
    if !ProjectsHost::is_server_connected(s, &active) {
        return false;
    }
    let switched = s.kernel.slots.untracked(&PROJECTS_STATE).server.as_ref() != Some(&active);
    if switched {
        *state(s) = State { server: Some(active), ..State::default() };
    }
    let near = matches!(*Tracked::untracked(&s.route), Route::Projects | Route::Board) && !s.settings_open() || board::settings_page_open(s);
    if *Tracked::untracked(&s.route) == Route::Projects && !s.settings_open() {
        board::load_git_hosts(s, tx);
    }
    let st = s.kernel.slots.untracked(&PROJECTS_STATE);
    // Coming near brings a far wait forward.
    let due = if near { st.next_poll.get().min(now + NEAR_INTERVAL) } else { st.next_poll.get() };
    st.next_poll.set(due);
    if now < due {
        return switched;
    }
    let wait = if near || matches!(st.fetch, Fetch::Failed(_)) { NEAR_INTERVAL } else { FAR_INTERVAL };
    st.next_poll.set(now + wait);
    if !list(s, server) {
        return switched;
    }
    if matches!(s.kernel.slots.untracked(&PROJECTS_STATE).fetch, Fetch::Idle | Fetch::Failed(_)) {
        state(s).fetch = Fetch::Pending;
        return true;
    }
    switched
}

fn list(s: &App, server: Server) -> bool {
    ask(s, "registered-projects", Box::pin(async move { server.registered_projects().await }), |s, res, tx| match res {
        Ok(TaskEndpoint::Supported(projects)) => listed(s, projects, tx),
        Ok(TaskEndpoint::Unsupported) => state(s).fetch = Fetch::Unsupported,
        Err(wire) => {
            // The list shown stays through one failed read.
            let st = state(s);
            if st.fetch != Fetch::Loaded {
                st.fetch = Fetch::Failed(board::git_host_error_message(&wire));
            }
        }
    })
}

/// Reads the list again now.
fn refresh(s: &App) {
    if let Some(server) = board::server(s) {
        list(s, server);
    }
}

fn listed(s: &mut App, projects: Vec<RegisteredProject>, tx: &mut Tx) {
    let active = crate::servers::runtime::active(s).clone();
    let first = claim_seed(&active);
    if projects.is_empty() && first {
        let used: Vec<String> = opencode_feature_projects::visited_projects(s)
            .into_iter()
            .filter(|project| project.id != "global")
            .map(|project| project.directory.clone())
            .collect();
        if !used.is_empty() {
            return register(s, used);
        }
    }
    let registered: Vec<Registered> = projects
        .iter()
        .map(|project| Registered {
            id: project.id.clone(),
            name: project.name.clone(),
            checkouts: project.repositories.iter().map(|repository| repository.project_id.clone()).collect(),
        })
        .collect();
    let unknown = registered.iter().flat_map(|project| &project.checkouts).any(|id| !s.projects.iter().any(|project| project.id == *id));
    let changed = Tracked::untracked(&s.project_state.registered).as_ref() != Some(&registered);
    let opened: Vec<String> = std::mem::take(&mut state(s).opened)
        .into_iter()
        .filter(|(id, directory)| !projects.iter().flat_map(|project| &project.repositories).any(|repository| repository.is(id, directory)))
        .map(|(_, directory)| directory)
        .collect();
    if changed {
        *s.project_state.registered = Some(registered);
        // The rows that show a session's project are kept while its badge is: it may have another name now.
        Tracked::touch(&s.appearance_state.icons);
        if unknown {
            // The menus draw a repository as the server's own project list has it.
            ProjectsHost::request_projects(s);
        }
    }
    let st = state(s);
    st.projects = projects;
    st.fetch = Fetch::Loaded;
    if !opened.is_empty() {
        register(s, opened);
    }
    tx.instant();
}

/// Registers each folder as a project of its own, then reads the list.
fn register(s: &App, directories: Vec<String>) {
    let Some(server) = board::server(s) else { return };
    let work = async move {
        for directory in directories {
            let repositories = vec![RepositoryInput { directory, ..RepositoryInput::default() }];
            // A folder that is gone is no project.
            server.create_registered_project(&RegisteredProjectInput { repositories, ..RegisteredProjectInput::default() }).await.ok();
        }
    };
    ask(s, "registered-projects-add", Box::pin(work), |s, (), _| refresh(s));
}

/// A folder was opened as a project somewhere else in the app: registers it, so it stays in the menus.
pub fn opened(s: &mut App, project: &str, directory: &str) {
    if project.is_empty() || directory.is_empty() {
        return;
    }
    let st = state(s);
    match st.fetch {
        Fetch::Unsupported => {}
        Fetch::Loaded => {
            if !st.projects.iter().flat_map(|registered| &registered.repositories).any(|repository| repository.is(project, directory)) {
                register(s, vec![directory.to_owned()]);
            }
        }
        Fetch::Idle | Fetch::Pending | Fetch::Failed(_) => st.opened.push((project.to_owned(), directory.to_owned())),
    }
}

/// Runs what a step of the form asks for.
pub fn run(s: &mut App, effects: Vec<Effect>, tx: &mut Tx) {
    for effect in effects {
        match effect {
            Effect::Inspect { key, directory } => inspect(s, key, directory, tx),
            Effect::Save { id, input } => save(s, id, input, tx),
            Effect::Close => {
                state(s).form = None;
                opencode_kernel::AppOverlays::on_overlay_closed(s, FORM_OVERLAY_ID);
            }
        }
    }
}

fn unreachable() -> String {
    opencode_i18n::t!("board.settings.gitHostsUnreachable").to_owned()
}

fn inspect(s: &mut App, key: u64, directory: String, tx: &mut Tx) {
    let started = board::server(s).is_some_and(|server| {
        ask(s, "registered-projects-inspect", Box::pin(async move { server.inspect_repository(&directory).await }), move |s, res, tx| {
            dispatch(s, Event::Inspected { key, res: res.map_err(|wire| board::git_host_error_message(&wire)) }, tx);
        })
    });
    if !started {
        dispatch(s, Event::Inspected { key, res: Err(unreachable()) }, tx);
    }
}

fn save(s: &mut App, id: Option<String>, input: RegisteredProjectInput, tx: &mut Tx) {
    let started = board::server(s).is_some_and(|server| {
        let work = async move {
            match id {
                Some(id) => server.update_registered_project(&id, &input).await,
                None => server.create_registered_project(&input).await,
            }
        };
        ask(s, "registered-projects-save", Box::pin(work), |s, res, tx| {
            let res = res.map(|project| put(s, project, tx)).map_err(|wire| board::git_host_error_message(&wire));
            dispatch(s, Event::Saved(res), tx);
        })
    });
    if !started {
        dispatch(s, Event::Saved(Err(unreachable())), tx);
    }
}

/// Puts a saved project in the list, and its repositories in the menus.
fn put(s: &mut App, project: RegisteredProject, tx: &mut Tx) {
    let ids: Vec<String> = project.repositories.iter().map(|repository| repository.project_id.clone()).collect();
    opencode_feature_projects::reopen_projects(s, &ids);
    let mut projects = std::mem::take(&mut state(s).projects);
    match projects.iter_mut().find(|other| other.id == project.id) {
        Some(other) => *other = project,
        None => projects.push(project),
    }
    projects.sort_by_cached_key(|project| project.name.to_lowercase());
    listed(s, projects, tx);
}

/// Saves the changed models of project `id` (`RegisteredProject.ModelsInput` fields; `null` inherits).
pub fn save_models(s: &mut App, id: &str, models: Value, tx: &mut Tx) {
    let Some(server) = board::server(s) else { return };
    let id = id.to_owned();
    let work = async move { server.patch_registered_project(&id, serde_json::json!({ "models": models })).await };
    ask(s, "registered-projects-models", Box::pin(work), |s, res, tx| match res {
        Ok(project) => put(s, project, tx),
        Err(wire) => failed(s, &wire),
    });
    tx.instant();
}

fn failed(s: &mut App, wire: &WireError) {
    crate::status_toast::failed_wire(s, opencode_i18n::t!("projects.failed"), wire);
}

/// Removes a project, and the repositories only it had from the menus. Folders and tasks stay.
pub fn delete(s: &mut App, id: String, tx: &mut Tx) {
    let Some(server) = board::server(s) else { return };
    let target = id.clone();
    let work = async move { server.delete_registered_project(&target).await };
    ask(s, "registered-projects-delete", Box::pin(work), move |s, res, tx| {
        if let Err(wire) = res {
            failed(s, &wire);
            return refresh(s);
        }
        let (gone, left): (Vec<_>, Vec<_>) = std::mem::take(&mut state(s).projects).into_iter().partition(|project| project.id == id);
        let kept = |project: &str| left.iter().flat_map(|other| &other.repositories).any(|repository| repository.project_id == project);
        let hidden: Vec<String> = gone
            .into_iter()
            .flat_map(|project| project.repositories)
            .map(|repository| repository.project_id)
            .filter(|project| !kept(project))
            .collect();
        for project in hidden {
            s.hide_project(&project, tx);
        }
        listed(s, left, tx);
    });
    tx.instant();
}
