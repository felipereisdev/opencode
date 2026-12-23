//! Settings › Board › Projects: the projects added to the app, and the GitHub or GitLab repository
//! each one's issues come from. It is the list of Settings › Projects, which every project menu
//! offers; the repository is the one behind `origin` unless the person chooses another.

use std::rc::Rc;

use opencode_feature_projects::{host::ProjectsHost, remote_picker};
use opencode_feature_settings::list;
use opencode_i18n::t;
use opencode_kit::model::{GitHostConnection, Project, ProjectRepository, ProjectSettings};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextEdit, TextStyle, Tx, col, row, text};
use rune_kit::{ButtonVariant, ControlSize, Loader, TextInput};
use rune_theme_opencode::icons as ic;
use serde_json::{Value, json};

use crate::App;
use crate::surfaces::compact;

use super::git_hosts::{self, Submit};
use super::{BOARD_STATE, SettingsTab, source};

const NAME: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const HINT: TextStyle = TextStyle::new(13.0, 440.0).lh(18.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const LABEL: TextStyle = TextStyle::new(12.0, 530.0).lh(16.0);
const MONO: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).mono();

/// What is known of a project's repository.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Repository {
    Loading,
    /// The one the person chose.
    Chosen(ProjectRepository),
    /// The one its `origin` remote points at.
    Detected(ProjectRepository),
    /// Its `origin` is on no saved host, or it has none.
    Missing,
    Failed(String),
}

impl Repository {
    fn of(settings: ProjectSettings) -> Self {
        settings.repository.map(Self::Chosen).or_else(|| settings.detected.map(Self::Detected)).unwrap_or(Self::Missing)
    }

    fn current(&self) -> Option<&ProjectRepository> {
        match self {
            Self::Chosen(found) | Self::Detected(found) => Some(found),
            Self::Loading | Self::Missing | Self::Failed(_) => None,
        }
    }
}

/// The one project whose repository is being changed.
#[derive(Default)]
pub enum Editor {
    #[default]
    Closed,
    Choosing { project: String, connection: String, repository: Box<TextEdit>, submit: Submit },
    /// Going back to the repository behind `origin`.
    Clearing { project: String },
}

#[derive(Default)]
pub struct State {
    pub repositories: Vec<(String, Repository)>,
    pub editor: Editor,
    spare: TextEdit,
}

impl State {
    fn repository(&self, project: &str) -> Option<&Repository> {
        self.repositories.iter().find(|(id, _)| id == project).map(|(_, found)| found)
    }

    fn set(&mut self, project: &str, value: Repository) {
        match self.repositories.iter_mut().find(|(id, _)| id == project) {
            Some((_, found)) => *found = value,
            None => self.repositories.push((project.to_owned(), value)),
        }
    }

    fn is_busy(&self) -> bool {
        matches!(&self.editor, Editor::Choosing { submit: Submit::Testing, .. } | Editor::Clearing { .. })
    }

    fn repository_mut(&mut self) -> &mut TextEdit {
        match &mut self.editor {
            Editor::Choosing { repository, submit, .. } => {
                if matches!(submit, Submit::Error(_)) {
                    *submit = Submit::Editing;
                }
                repository
            }
            Editor::Closed | Editor::Clearing { .. } => &mut self.spare,
        }
    }
}

pub enum Event {
    /// The page shows this project.
    Shown { project: String },
    Retry { project: String },
    Loaded { project: String, res: Result<ProjectSettings, String> },
    Open { project: String, connection: String },
    PickConnection(String),
    Cancel,
    Submit,
    Clear { project: String },
    Saved { project: String, res: Result<ProjectSettings, String> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    Fetch { project: String },
    /// `None` goes back to the repository behind `origin`.
    Save { project: String, repository: Option<ProjectRepository> },
}

/// Pure state transition function; the caller runs any returned [`Effect`].
pub fn step(state: &mut State, event: Event) -> Option<Effect> {
    match event {
        Event::Shown { project } => {
            if state.repository(&project).is_some() {
                return None;
            }
            state.set(&project, Repository::Loading);
            Some(Effect::Fetch { project })
        }
        Event::Retry { project } => {
            if !matches!(state.repository(&project), Some(Repository::Failed(_))) {
                return None;
            }
            state.set(&project, Repository::Loading);
            Some(Effect::Fetch { project })
        }
        Event::Loaded { project, res } => {
            state.set(&project, res.map_or_else(Repository::Failed, Repository::of));
            None
        }
        Event::Open { project, connection } => {
            if state.is_busy() {
                return None;
            }
            let current = state.repository(&project).and_then(Repository::current).cloned();
            let (connection, repository) = current.map_or((connection, TextEdit::default()), |now| (now.connection_id, TextEdit::new(&now.project)));
            state.editor = Editor::Choosing { project, connection, repository: Box::new(repository), submit: Submit::Editing };
            None
        }
        Event::PickConnection(id) => {
            if let Editor::Choosing { connection, submit, .. } = &mut state.editor
                && *submit != Submit::Testing
            {
                *connection = id;
                *submit = Submit::Editing;
            }
            None
        }
        Event::Cancel => {
            if !state.is_busy() {
                state.editor = Editor::Closed;
            }
            None
        }
        Event::Submit => {
            let Editor::Choosing { project, connection, repository, submit } = &mut state.editor else { return None };
            let path = repository.text.trim();
            if *submit == Submit::Testing || path.is_empty() || connection.is_empty() {
                return None;
            }
            *submit = Submit::Testing;
            let repository = Some(ProjectRepository { connection_id: connection.clone(), project: path.to_owned() });
            Some(Effect::Save { project: project.clone(), repository })
        }
        Event::Clear { project } => {
            if state.is_busy() {
                return None;
            }
            state.editor = Editor::Clearing { project: project.clone() };
            Some(Effect::Save { project, repository: None })
        }
        Event::Saved { project, res } => {
            match (res, &mut state.editor) {
                (Ok(settings), _) => {
                    state.set(&project, Repository::of(settings));
                    state.editor = Editor::Closed;
                }
                (Err(message), Editor::Choosing { submit, .. }) => *submit = Submit::Error(message),
                (Err(message), Editor::Clearing { .. }) => {
                    state.set(&project, Repository::Failed(message));
                    state.editor = Editor::Closed;
                }
                (Err(_), Editor::Closed) => {}
            }
            None
        }
    }
}

/// Reads the repository of every project the tab shows, once a visit.
pub fn load(s: &mut App, tx: &mut Tx) -> bool {
    let settings = &s.kernel.slots.untracked(&BOARD_STATE).settings;
    if settings.tab != SettingsTab::Projects || source::server(s).is_none() {
        return false;
    }
    let unread: Vec<String> =
        s.used_projects().into_iter().filter(|project| settings.projects.repository(&project.id).is_none()).map(|project| project.id.clone()).collect();
    let any = !unread.is_empty();
    for project in unread {
        dispatch(s, Event::Shown { project }, tx);
    }
    any
}

/// Forgets what was read, for when the saved hosts change what `origin` resolves to.
pub fn forget(s: &mut App) {
    s.kernel.slots.get_mut(&BOARD_STATE).settings.projects.repositories.clear();
}

fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    let opened = matches!(event, Event::Open { .. });
    let effect = step(&mut s.kernel.slots.get_mut(&BOARD_STATE).settings.projects, event);
    if opened {
        tx.focus_when_shown("board-projects-repository", false);
    }
    tx.instant();
    let (Some(effect), Some(server)) = (effect, source::server(s)) else { return };
    let (deliver, asked_of) = (s.deliverer(), crate::servers::runtime::active(s).clone());
    let lost = effect.clone();
    let started = opencode_kit::async_task::spawn_async("board-project-repository", async move {
        let event = match effect {
            Effect::Fetch { project } => {
                let res = server.project_board_settings(&project).await.map_err(|wire| source::git_host_error_message(&wire));
                Event::Loaded { project, res }
            }
            Effect::Save { project, repository } => {
                let value = repository.map_or(Value::Null, |to| json!({ "connectionID": to.connection_id, "project": to.project }));
                let res = server.update_project_board_settings(&project, json!({ "repository": value })).await;
                Event::Saved { project, res: res.map_err(|wire| source::git_host_error_message(&wire)) }
            }
        };
        deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
            // Another server's projects can have the same IDs.
            if *crate::servers::runtime::active(s) == asked_of {
                dispatch(s, event, tx);
            }
        }));
    });
    if started.is_err() {
        let message = t!("board.settings.gitHostsUnreachable").to_owned();
        let event = match lost {
            Effect::Fetch { project } => Event::Loaded { project, res: Err(message) },
            Effect::Save { project, .. } => Event::Saved { project, res: Err(message) },
        };
        dispatch(s, event, tx);
    }
}

/// Picks a folder and adds it as a project, staying on this tab.
fn add(s: &mut App, tx: &mut Tx) {
    let server = ProjectsHost::active_server(s);
    let on_pick: remote_picker::OnPick = Rc::new(|host, directory, tx| {
        tx.instant();
        opencode_feature_projects::open_project_dir(host, &directory, false, tx);
    });
    remote_picker::pick_settling(s, &server, t!("command.project.open").to_owned(), tx, on_pick, None);
}

// View ----------------------------------------------------------------------------------------

fn sized(el: El, narrow: bool) -> El {
    if narrow { el.h(compact::TOUCH) } else { el }
}

fn action(p: &Pal, narrow: bool, words: &str, variant: ButtonVariant, enabled: bool, key: String, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let control = button(words, variant)
        .control_size(if narrow { ControlSize::Regular } else { ControlSize::Small })
        .disabled(!enabled)
        .on_press(press)
        .build(&kit(p))
        .key(key)
        .cursor(if enabled { Cursor::Pointer } else { Cursor::NotAllowed });
    sized(control, narrow)
}

/// Settings › Board › Projects, under its tab.
pub fn panel(s: &App, p: &Pal) -> El {
    let narrow = compact::on(s);
    let stacked = narrow || opencode_feature_settings::rows_wrap();
    let projects = s.used_projects();
    let settings = &s.kernel.slots.get(&BOARD_STATE).settings;
    let hosts: &[GitHostConnection] = if let git_hosts::Load::Loaded(hosts) = &settings.git_hosts.load { hosts } else { &[] };
    let busy = settings.projects.is_busy();
    let add = sized(
        button(t!("home.project.add"), ButtonVariant::Neutral)
            .control_size(if narrow { ControlSize::Regular } else { ControlSize::Small })
            .icon(&ic::PLUS)
            .on_press(add)
            .build(&kit(p))
            .key("board-projects-add")
            .cursor(Cursor::Pointer),
        narrow,
    );
    let rows: Vec<El> = projects.iter().map(|project| project_row(p, project, &settings.projects, hosts, busy, narrow, stacked)).collect();
    let body = if rows.is_empty() {
        text(t!("board.projects.empty")).key("board-projects-empty").font(HINT).color(p.muted).w_full().wrap()
    } else {
        list(p, "board-projects-list", rows)
    };
    col()
        .key("board-settings-projects")
        .w_full()
        .gap(12.0)
        .child(text(t!("board.projects.hint")).font(HINT).color(p.muted).w_full().wrap())
        .child(body)
        .child(if narrow { add.w_full() } else { row().child(add) })
}

fn project_row(p: &Pal, project: &Project, st: &State, hosts: &[GitHostConnection], busy: bool, narrow: bool, stacked: bool) -> El {
    let id = &project.id;
    let found = st.repository(id).unwrap_or(&Repository::Loading);
    let path = text(project.directory.clone()).font(MONO).color(p.faint).w_full();
    let info = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(4.0)
        .child(text(project.name.clone()).font(NAME).color(p.text).w_full().wrap_anywhere())
        .child(if stacked { path.wrap_anywhere() } else { path.truncate() })
        .child(repository_line(p, found, hosts));
    let editing = matches!(&st.editor, Editor::Choosing { project, .. } if project == id);
    let clearing = matches!(&st.editor, Editor::Clearing { project } if project == id);
    let mut actions = row().gap(6.0).center_y().flex_wrap();
    if let Repository::Failed(_) = found {
        let project = id.clone();
        actions = actions.child(action(p, narrow, t!("board.settings.gitHostsRetry"), ButtonVariant::GhostMuted, !busy, format!("board-projects-retry-{id}"), move |s, tx| {
            dispatch(s, Event::Retry { project: project.clone() }, tx);
        }));
    }
    let (target, first) = (id.clone(), hosts.first().map(|host| host.id.clone()).unwrap_or_default());
    let words = if found.current().is_some() { t!("board.projects.change") } else { t!("board.projects.choose") };
    let ready = !busy && *found != Repository::Loading;
    actions = actions.child(action(p, narrow, words, ButtonVariant::GhostMuted, ready, format!("board-projects-change-{id}"), move |s, tx| {
        dispatch(s, Event::Open { project: target.clone(), connection: first.clone() }, tx);
    }));
    if clearing || matches!(found, Repository::Chosen(_)) {
        let target = id.clone();
        let variant = if clearing { ButtonVariant::Loading } else { ButtonVariant::GhostMuted };
        actions = actions.child(action(p, narrow, t!("board.projects.useOrigin"), variant, !busy, format!("board-projects-origin-{id}"), move |s, tx| {
            dispatch(s, Event::Clear { project: target.clone() }, tx);
        }));
    }
    let target = id.clone();
    actions = actions.child(action(p, narrow, t!("board.projects.remove"), ButtonVariant::GhostMuted, !busy, format!("board-projects-remove-{id}"), move |s, tx| {
        opencode_feature_settings::SettingsHost::hide_project(s, &target, tx);
    }));
    let top = if stacked {
        col().w_full().gap(10.0).child(info.w_full()).children((!editing).then(|| actions.w_full()))
    } else {
        row().w_full().gap(16.0).center_y().child(info).children((!editing).then_some(actions))
    };
    let form = match &st.editor {
        Editor::Choosing { project, connection, repository, submit } if project == id => Some(form(p, hosts, connection, repository, submit, narrow)),
        _ => None,
    };
    col().key(format!("board-projects-row-{id}")).w_full().py(16.0).gap(12.0).child(top).children(form)
}

fn repository_line(p: &Pal, found: &Repository, hosts: &[GitHostConnection]) -> El {
    let named = |to: &ProjectRepository| {
        let host = hosts.iter().find(|host| host.id == to.connection_id).map_or_else(|| t!("board.projects.hostRemoved").to_owned(), |host| host.name.clone());
        format!("{host} · {}", to.project)
    };
    let words = |line: String, ink| text(line).font(META).color(ink).w_full().wrap_anywhere();
    match found {
        Repository::Loading => row().h(16.0).center_y().child(Loader::new().size(12.0).build(&kit(p))),
        Repository::Chosen(to) => words(named(to), p.text),
        Repository::Detected(to) => words(format!("{} · {}", named(to), t!("board.projects.fromOrigin")), p.text),
        Repository::Missing => words(t!("board.projects.missing").to_owned(), p.muted),
        Repository::Failed(message) => words(message.clone(), p.danger),
    }
}

fn form(p: &Pal, hosts: &[GitHostConnection], connection: &str, repository: &TextEdit, submit: &Submit, narrow: bool) -> El {
    let testing = *submit == Submit::Testing;
    let key = "board-projects-form";
    let cancel = action(p, narrow, t!("board.settings.gitHostsCancel"), ButtonVariant::Ghost, !testing, "board-projects-cancel".to_owned(), |s, tx| dispatch(s, Event::Cancel, tx));
    if hosts.is_empty() {
        let open = action(p, narrow, t!("board.projects.addHost"), ButtonVariant::Neutral, true, "board-projects-add-host".to_owned(), |s, tx| {
            dispatch(s, Event::Cancel, tx);
            super::settings::open_tab(s, SettingsTab::GitHosts, tx);
        });
        return col()
            .key(key)
            .w_full()
            .gap(10.0)
            .child(text(t!("board.projects.noHosts")).font(HINT).color(p.muted).w_full().wrap())
            .child(row().w_full().gap(8.0).justify_end().child(cancel).child(open));
    }
    let choices = row().w_full().gap(6.0).flex_wrap().children(hosts.iter().map(|host| {
        let variant = if host.id == connection { ButtonVariant::Neutral } else { ButtonVariant::GhostMuted };
        let id = host.id.clone();
        action(p, narrow, &host.name, variant, !testing, format!("board-projects-host-{}", host.id), move |s, tx| {
            dispatch(s, Event::PickConnection(id.clone()), tx);
        })
    }));
    let field = sized(
        TextInput::new(repository)
            .width(None)
            .spellcheck(false)
            .disabled(testing)
            .placeholder(t!("board.projects.repositoryPlaceholder"))
            .label(t!("board.projects.repository"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| s.kernel.slots.get_mut(&BOARD_STATE).settings.projects.repository_mut())
            .on_submit(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Submit, tx))
            .build(&kit(p))
            .key("board-projects-repository"),
        narrow,
    );
    let can_save = !testing && !repository.text.trim().is_empty() && hosts.iter().any(|host| host.id == connection);
    let (words, variant) =
        if testing { (t!("board.settings.gitHostsTesting"), ButtonVariant::Loading) } else { (t!("board.settings.gitHostsSave"), ButtonVariant::Contrast) };
    let save = action(p, narrow, words, variant, can_save, "board-projects-save".to_owned(), |s, tx| dispatch(s, Event::Submit, tx));
    let error = if let Submit::Error(message) = submit { Some(text(message.clone()).font(META).color(p.danger).w_full().wrap_anywhere()) } else { None };
    let group = |words: &str, control: El| col().w_full().min_w(0.0).gap(6.0).child(text(words.to_owned()).font(LABEL).color(p.text)).child(control);
    let footer = row().w_full().gap(8.0).child(cancel);
    let footer = if narrow { footer.child(save.grow(1.0)) } else { footer.justify_end().child(save) };
    col()
        .key(key)
        .w_full()
        .gap(10.0)
        .child(group(t!("board.projects.host"), choices))
        .child(group(t!("board.projects.repository"), field))
        .children(error)
        .child(footer)
}
