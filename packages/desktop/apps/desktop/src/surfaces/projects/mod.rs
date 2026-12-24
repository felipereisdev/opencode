//! Projects: the ones registered on the active server, each with the repositories that make it up
//! (the fork's `/api/experimental/registered-project`). The page lists, adds, edits and removes
//! them; every project menu offers the ones listed here, and a board task gets all of its
//! project's repositories.

#![forbid(unsafe_code)]

mod delete;
mod dialog;
pub mod form;
pub mod source;
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub(super) mod story;
pub mod view;

use std::cell::Cell;

use opencode_feature_projects::{ProjectsHost, remote_picker};
use opencode_kernel::{AppOverlays, CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::{ProjectRepository, RegisteredProject, RegisteredRepository, TaskInfo};
use opencode_kit::servers::ServerKey;
use rune::{Icon, Tx};

use crate::{App, Route};

use form::{Event, Form};
use source::Fetch;

/// Two folders, one over the other: a project and its repositories.
pub static PROJECTS: Icon = Icon {
    name: "projects",
    view: 16.0,
    body: r#"<path d="M4.5 5V2.5H7.5L8.75 4H14.5V10.5H13" stroke="currentColor"/><path d="M1.5 6.5H4.5L5.75 8H11.5V13.5H1.5V6.5Z" stroke="currentColor"/>"#,
};

pub const FORM_OVERLAY_ID: &str = "projects.form";
pub const DELETE_OVERLAY_ID: &str = "projects.delete";

#[derive(Default)]
pub struct State {
    /// The server `projects` are of.
    pub server: Option<ServerKey>,
    pub fetch: Fetch,
    pub projects: Vec<RegisteredProject>,
    /// Folders opened elsewhere in the app before the list came: `(project ID, folder)`.
    opened: Vec<(String, String)>,
    pub form: Option<Box<Form>>,
    /// The project whose removal waits for a yes.
    pub confirm_delete: Option<String>,
    /// When the next list request may go out, in the tick clock's seconds.
    pub next_poll: Cell<f64>,
}

pub(crate) static PROJECTS_STATE: Slot<State> = Slot::new();

fn state(s: &mut App) -> &mut State {
    s.kernel.slots.get_mut(&PROJECTS_STATE)
}

/// Opens the page, or returns to the prior tab (or Home) when it is already open.
pub fn toggle(s: &mut App, tx: &mut Tx) {
    s.close_settings();
    if *s.route == Route::Projects {
        if let Some(uid) = s.gestures.home_return_tab.take()
            && s.tabs.iter().any(|tab| tab.uid() == uid && s.tab_visible(tab))
        {
            s.select_tab(&uid, tx);
            return;
        }
        s.go_home(tx);
        return;
    }
    open(s, tx);
}

pub fn open(s: &mut App, tx: &mut Tx) {
    s.close_settings();
    if let Some(cur) = s.current_tab() {
        *s.gestures.home_return_tab = Some(cur);
    }
    *s.route = Route::Projects;
    s.kernel.slots.untracked(&PROJECTS_STATE).next_poll.set(0.0);
    tx.instant();
}

/// Closes the question or the form open over the page, for the browser's Back. False when there is none.
#[cfg(target_arch = "wasm32")]
pub fn close_over(s: &mut App, tx: &mut Tx) -> bool {
    let st = s.kernel.slots.untracked(&PROJECTS_STATE);
    if st.confirm_delete.is_some() {
        cancel_delete(s, tx);
        return true;
    }
    if st.form.is_some() {
        dispatch(s, Event::Close, tx);
        return true;
    }
    false
}

// What the menus offer ------------------------------------------------------------------------

/// A project a board task can go to.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Choice {
    /// `None` on a server that registers no projects, where one checkout is the whole project.
    pub id: Option<String>,
    pub name: String,
    pub repositories: Vec<RegisteredRepository>,
    /// The Jira project linked to it.
    pub tracker: Option<ProjectRepository>,
}

impl Choice {
    fn registered(project: &RegisteredProject) -> Self {
        Self { id: Some(project.id.clone()), name: project.name.clone(), repositories: project.repositories.clone(), tracker: project.tracker.clone() }
    }

    /// What names it in a menu.
    pub fn key(&self) -> &str {
        self.id.as_deref().unwrap_or_else(|| self.directory())
    }

    /// Its first repository's folder.
    pub fn directory(&self) -> &str {
        self.repositories.first().map_or("", |repository| repository.directory.as_str())
    }
}

/// The projects a board task can go to: the registered ones, or, on a server that registers none,
/// the ones this client used.
pub fn choices(s: &App) -> Vec<Choice> {
    let st = s.kernel.slots.get(&PROJECTS_STATE);
    if st.fetch == Fetch::Loaded {
        return st.projects.iter().map(Choice::registered).collect();
    }
    s.used_projects()
        .into_iter()
        .map(|project| Choice {
            id: None,
            name: project.name.clone(),
            repositories: vec![RegisteredRepository {
                directory: project.directory.clone(),
                project_id: project.id.clone(),
                name: opencode_feature_projects::folder_name(&project.directory),
                ..RegisteredRepository::default()
            }],
            tracker: None,
        })
        .collect()
}

/// The project a new task goes to: the one of the checkout used last, else the first.
pub fn default_choice(s: &App) -> Option<Choice> {
    let all = choices(s);
    let last = s.last_used_project().map(|project| project.id.clone());
    let at = all.iter().position(|choice| choice.repositories.iter().any(|repository| Some(&repository.project_id) == last.as_ref())).unwrap_or(0);
    all.into_iter().nth(at)
}

/// The name of the project a task belongs to.
pub fn task_project(s: &App, task: &TaskInfo) -> String {
    let registered = &s.kernel.slots.get(&PROJECTS_STATE).projects;
    if let Some(project) = registered.iter().find(|project| Some(&project.id) == task.project.as_ref()) {
        return project.name.clone();
    }
    s.projects
        .iter()
        .find(|project| project.id == task.project_id || project.directory == task.directory)
        .map_or_else(|| opencode_feature_projects::folder_name(&task.directory), |project| project.name.clone())
}

// The form ------------------------------------------------------------------------------------

pub fn open_new(s: &mut App, tx: &mut Tx) {
    if *s.route != Route::Projects {
        open(s, tx);
    }
    state(s).form = Some(Box::new(Form::new()));
    AppOverlays::on_overlay_opened(s, FORM_OVERLAY_ID, None);
    tx.focus_when_shown("projects-form-name", false);
    tx.instant();
}

pub fn open_edit(s: &mut App, id: &str, tx: &mut Tx) {
    let Some(project) = state(s).projects.iter().find(|project| project.id == id).cloned() else { return };
    let (form, effects) = Form::edit(&project);
    state(s).form = Some(Box::new(form));
    AppOverlays::on_overlay_opened(s, FORM_OVERLAY_ID, None);
    tx.instant();
    source::run(s, effects, tx);
}

/// Steps the open form and runs what the step asks for.
pub fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    let Some(form) = state(s).form.as_deref_mut() else { return };
    let effects = form::step(form, event);
    tx.instant();
    source::run(s, effects, tx);
}

/// Chooses a folder on the active server and puts its repository in the form.
fn add_repository(s: &mut App, tx: &mut Tx) {
    let server = ProjectsHost::active_server(s);
    let deliver = s.deliverer();
    let on_pick: remote_picker::OnPick = std::rc::Rc::new(move |_, directory, _| {
        deliver(Box::new(move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Picked(directory), tx)));
    });
    remote_picker::pick_settling(s, &server, opencode_i18n::t!("projects.form.pickFolder").to_owned(), tx, on_pick, None);
}

// Removing ------------------------------------------------------------------------------------

pub fn ask_delete(s: &mut App, id: &str, tx: &mut Tx) {
    state(s).confirm_delete = Some(id.to_owned());
    AppOverlays::on_overlay_opened(s, DELETE_OVERLAY_ID, None);
    tx.instant();
}

pub fn cancel_delete(s: &mut App, tx: &mut Tx) {
    if state(s).confirm_delete.take().is_none() {
        return;
    }
    AppOverlays::on_overlay_closed(s, DELETE_OVERLAY_ID);
    tx.animated();
}

fn confirm_delete(s: &mut App, tx: &mut Tx) {
    let Some(id) = state(s).confirm_delete.take() else { return };
    AppOverlays::on_overlay_closed(s, DELETE_OVERLAY_ID);
    source::delete(s, id, tx);
    tx.animated();
}

pub struct ProjectsFeature;

impl Feature<App> for ProjectsFeature {
    fn id(&self) -> &'static str {
        "feature.registered_projects"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&PROJECTS_STATE);
        builder.add_command(
            CommandEntry::<App>::from_key("projects.open", opencode_i18n::key!("projects.title"), crate::commands::order::PROJECTS, toggle)
                .section("view"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(FORM_OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    dialog::view(s, p, cx)
                })
                .with_dismiss(|s, tx| dispatch(s, Event::Close, tx)),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(DELETE_OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    delete::view(s, p, cx)
                })
                .with_dismiss(cancel_delete),
        );
        builder.schedule(crate::tick::stage::REACT_SHELL, "projects.poll", source::poll);
    }
}
