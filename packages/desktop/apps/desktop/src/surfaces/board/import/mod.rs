//! Importing issues: the open issues of a project's GitHub or GitLab repository, or of its task
//! provider, picked and turned into tasks one by one. The dialog is one explicit machine (`step(&mut Import, Event) -> Effects`);
//! [`view`] draws it.

pub(super) mod view;
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub mod story;

use std::collections::BTreeSet;

use opencode_kit::client::is_task_repository_missing;
use opencode_kit::model::{TaskHost, TaskIssue, TaskIssuePage};
use rune::{TextEdit, Tx};

use crate::App;

use crate::surfaces::projects::{self, Choice, choices, default_choice};

use super::{BOARD_STATE, Column, IMPORT_OVERLAY_ID, source};

/// The server's flag for importing.
pub const FLAG: &str = "task_import";
/// How long the search waits for the person to stop typing: GitHub allows 30 searches a minute.
const SETTLE: std::time::Duration = std::time::Duration::from_millis(450);

/// Where the issues shown come from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Origin {
    /// One of the project's repositories, by its folder.
    Repository(String),
    /// Its task provider.
    Tracker,
}

impl Origin {
    /// A project with a task provider keeps its issues there.
    fn first(project: &Choice) -> Self {
        if project.tracker.is_some() { Self::Tracker } else { Self::Repository(project.directory().to_owned()) }
    }
}

/// The open import dialog.
pub struct Import {
    /// The project the tasks will belong to.
    pub project: Choice,
    pub origin: Origin,
    pub search: TextEdit,
    pub label: Option<String>,
    /// Only issues assigned to the token's user.
    pub assigned: bool,
    /// The repository or project the issues come from, once the server named it.
    pub repository: Option<(TaskHost, String)>,
    /// Its labels, to filter by.
    pub labels: Vec<String>,
    /// The search text last seen; a change waits for [`Event::Settled`].
    typed: String,
    /// Counts the lists asked for, so a late answer to an older filter is dropped.
    asked: u64,
    pub phase: Phase,
}

/// Where the dialog stands.
#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    Loading,
    Listed(Listed),
    /// The project has nothing to import from: the person chooses it in the project's form.
    NoRepository(String),
    Failed(String),
    Importing(Run),
    /// Every picked issue was tried, and these could not be imported.
    Finished { imported: usize, failed: Vec<Failure> },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Listed {
    pub issues: Vec<TaskIssue>,
    pub picked: BTreeSet<u64>,
    pub more: More,
}

/// The pages after the ones shown.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum More {
    #[default]
    None,
    /// The next page to ask for.
    Next(u32),
    Loading(u32),
}

/// An import on its way: one issue at a time, in the list's order.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub current: TaskIssue,
    pub waiting: Vec<TaskIssue>,
    pub imported: usize,
    pub failed: Vec<Failure>,
}

impl Run {
    pub fn total(&self) -> usize {
        self.done() + 1 + self.waiting.len()
    }

    pub fn done(&self) -> usize {
        self.imported + self.failed.len()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub number: u64,
    pub title: String,
    pub reason: String,
}

/// Why a list could not be read.
pub enum ListError {
    NoRepository(String),
    Other(String),
}

pub enum Event {
    PickProject(Choice),
    PickOrigin(Origin),
    PickLabel(Option<String>),
    ToggleAssigned,
    Typed(String),
    /// The person stopped typing this text.
    Settled(String),
    Retry,
    LoadMore,
    Listed { asked: u64, page: u32, res: Result<TaskIssuePage, ListError> },
    Toggle(u64),
    /// Picks every issue shown that is not a task yet, or none when all are.
    ToggleAll,
    Submit,
    Imported { number: u64, res: Result<(), String> },
    Close,
}

#[derive(Debug, PartialEq)]
pub enum Effect {
    List { asked: u64, page: u32 },
    Settle(String),
    Import { number: u64 },
    /// The board has a new task.
    Refresh,
    Close,
}

impl Import {
    pub(super) fn new(project: Choice) -> Self {
        let mut search = TextEdit::default();
        search.focused = true;
        Self {
            origin: Origin::first(&project),
            project,
            search,
            label: None,
            assigned: false,
            repository: None,
            labels: Vec::new(),
            typed: String::new(),
            asked: 0,
            phase: Phase::Loading,
        }
    }

    /// Asks for the first page again, under the filters as they are.
    fn reload(&mut self) -> Vec<Effect> {
        self.asked += 1;
        self.phase = Phase::Loading;
        vec![Effect::List { asked: self.asked, page: 1 }]
    }

    /// Shows the issues of `origin`, whose labels are its own.
    fn turn_to(&mut self, origin: Origin) -> Vec<Effect> {
        self.origin = origin;
        self.label = None;
        self.labels.clear();
        self.repository = None;
        self.reload()
    }

    /// Whether the filters can change: not while an import runs or its result shows.
    pub fn browsing(&self) -> bool {
        !matches!(self.phase, Phase::Importing(_) | Phase::Finished { .. })
    }

    /// How the issues' host writes issue `number`.
    pub fn reference(&self, number: u64) -> String {
        self.repository.as_ref().map_or_else(|| format!("#{number}"), |(host, project)| host.issue(project, number))
    }

    /// The folder the server finds the project by, and whether the issues are its task provider's.
    fn place(&self) -> (String, bool) {
        match &self.origin {
            Origin::Repository(directory) => (directory.clone(), false),
            Origin::Tracker => (self.project.directory().to_owned(), true),
        }
    }

    pub fn picked(&self) -> usize {
        if let Phase::Listed(list) = &self.phase { list.picked.len() } else { 0 }
    }
}

impl Listed {
    fn importable(&self) -> impl Iterator<Item = u64> + '_ {
        self.issues.iter().filter(|issue| issue.task_id.is_none()).map(|issue| issue.number)
    }

    pub fn has_importable(&self) -> bool {
        self.importable().next().is_some()
    }

    pub fn all_picked(&self) -> bool {
        self.has_importable() && self.importable().all(|number| self.picked.contains(&number))
    }
}

/// Pure state transition; the caller runs the returned [`Effect`]s in order.
pub fn step(state: &mut Import, event: Event) -> Vec<Effect> {
    match event {
        Event::PickProject(project) if state.browsing() && project != state.project => {
            let origin = Origin::first(&project);
            state.project = project;
            state.turn_to(origin)
        }
        Event::PickOrigin(origin) if state.browsing() && origin != state.origin => state.turn_to(origin),
        Event::PickLabel(label) if state.browsing() && label != state.label => {
            state.label = label;
            state.reload()
        }
        Event::ToggleAssigned if state.browsing() => {
            state.assigned = !state.assigned;
            state.reload()
        }
        Event::Typed(text) if state.browsing() && text != state.typed => {
            state.typed.clone_from(&text);
            vec![Effect::Settle(text)]
        }
        // Text typed since then has its own wait.
        Event::Settled(text) if state.browsing() && text == state.typed => state.reload(),
        Event::Retry if matches!(state.phase, Phase::Failed(_) | Phase::NoRepository(_) | Phase::Finished { .. }) => state.reload(),
        Event::LoadMore => {
            let Phase::Listed(list) = &mut state.phase else { return Vec::new() };
            let More::Next(page) = list.more else { return Vec::new() };
            list.more = More::Loading(page);
            vec![Effect::List { asked: state.asked, page }]
        }
        Event::Listed { asked, page, res } if asked == state.asked => {
            listed(state, page, res);
            Vec::new()
        }
        Event::Toggle(number) => {
            let Phase::Listed(list) = &mut state.phase else { return Vec::new() };
            if !list.picked.remove(&number) && list.importable().any(|n| n == number) {
                list.picked.insert(number);
            }
            Vec::new()
        }
        Event::ToggleAll => {
            let Phase::Listed(list) = &mut state.phase else { return Vec::new() };
            list.picked = if list.all_picked() { BTreeSet::new() } else { list.importable().collect() };
            Vec::new()
        }
        Event::Submit => {
            let Phase::Listed(list) = &state.phase else { return Vec::new() };
            let mut waiting: Vec<TaskIssue> = list.issues.iter().filter(|issue| list.picked.contains(&issue.number)).cloned().collect();
            if waiting.is_empty() {
                return Vec::new();
            }
            let current = waiting.remove(0);
            let number = current.number;
            state.phase = Phase::Importing(Run { current, waiting, imported: 0, failed: Vec::new() });
            vec![Effect::Import { number }]
        }
        Event::Imported { number, res } => imported(state, number, res),
        Event::Close => vec![Effect::Close],
        _ => Vec::new(),
    }
}

fn listed(state: &mut Import, page: u32, res: Result<TaskIssuePage, ListError>) {
    match res {
        Ok(found) => {
            let more = if found.more { More::Next(page + 1) } else { More::None };
            if page == 1 {
                state.repository = Some((found.host, found.project));
                state.labels = found.labels;
                state.phase = Phase::Listed(Listed { issues: found.issues, picked: BTreeSet::new(), more });
                return;
            }
            let Phase::Listed(list) = &mut state.phase else { return };
            // An issue updated meanwhile moves between pages.
            list.issues.extend(found.issues.into_iter().filter(|issue| !list.issues.iter().any(|shown| shown.number == issue.number)).collect::<Vec<_>>());
            list.more = more;
        }
        // The pages shown stay, and the button asks again.
        Err(_) if page > 1 => {
            if let Phase::Listed(list) = &mut state.phase {
                list.more = More::Next(page);
            }
        }
        Err(ListError::NoRepository(message)) => state.phase = Phase::NoRepository(message),
        Err(ListError::Other(message)) => state.phase = Phase::Failed(message),
    }
}

fn imported(state: &mut Import, number: u64, res: Result<(), String>) -> Vec<Effect> {
    let Phase::Importing(run) = &mut state.phase else { return Vec::new() };
    if run.current.number != number {
        return Vec::new();
    }
    let mut effects = Vec::new();
    match res {
        Ok(()) => {
            run.imported += 1;
            effects.push(Effect::Refresh);
        }
        Err(reason) => run.failed.push(Failure { number, title: run.current.title.clone(), reason }),
    }
    if !run.waiting.is_empty() {
        run.current = run.waiting.remove(0);
        effects.push(Effect::Import { number: run.current.number });
        return effects;
    }
    if run.failed.is_empty() {
        effects.push(Effect::Close);
        return effects;
    }
    state.phase = Phase::Finished { imported: run.imported, failed: std::mem::take(&mut run.failed) };
    effects
}

/// Whether the server's flag for importing, and for Jira with it, is on.
pub fn enabled(s: &App) -> bool {
    crate::session::meta::flags::server_flag_state(s, crate::servers::runtime::active(s), FLAG) == Some(true)
}

/// Whether the board offers the import.
pub fn offered(s: &App) -> bool {
    !choices(s).is_empty() && enabled(s)
}

pub fn open(s: &mut App, tx: &mut Tx) {
    let Some(project) = default_choice(s) else { return };
    let mut import = Import::new(project);
    let effects = import.reload();
    s.kernel.slots.get_mut(&BOARD_STATE).import = Some(Box::new(import));
    // Their names tell where the issues can come from.
    source::load_git_hosts(s, tx);
    tx.focus("board-import-search", false);
    tx.instant();
    run(s, effects, tx);
}

/// Steps the open dialog and runs what the step asks for.
pub fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    let Some(import) = s.kernel.slots.get_mut(&BOARD_STATE).import.as_deref_mut() else { return };
    let effects = step(import, event);
    tx.instant();
    run(s, effects, tx);
}

/// Tells the dialog when its search text changed.
pub fn watch_search(s: &mut App, tx: &mut Tx) {
    let Some(import) = s.kernel.slots.untracked(&BOARD_STATE).import.as_deref() else { return };
    let text = import.search.text.trim();
    if import.browsing() && text != import.typed {
        let text = text.to_owned();
        dispatch(s, Event::Typed(text), tx);
    }
}

/// The project's form, where its repositories' hosts and its task provider are chosen.
pub fn choose_origin(s: &mut App, tx: &mut Tx) {
    let project = s.kernel.slots.get(&BOARD_STATE).import.as_deref().and_then(|import| import.project.id.clone());
    dispatch(s, Event::Close, tx);
    projects::open(s, tx);
    if let Some(id) = project {
        projects::open_edit(s, &id, tx);
    }
}

fn run(s: &mut App, effects: Vec<Effect>, tx: &mut Tx) {
    for effect in effects {
        match effect {
            Effect::List { asked, page } => list(s, asked, page, tx),
            Effect::Settle(text) => settle(s, text, tx),
            Effect::Import { number } => import_one(s, number, tx),
            Effect::Refresh => {
                let st = s.kernel.slots.get_mut(&BOARD_STATE);
                // A narrow board shows one column: the one the new tasks land in.
                st.column = Some(Column::Todo);
                st.next_poll.set(0.0);
            }
            Effect::Close => {
                s.kernel.slots.get_mut(&BOARD_STATE).import = None;
                opencode_kernel::AppOverlays::on_overlay_closed(s, IMPORT_OVERLAY_ID);
            }
        }
    }
}

fn settle(s: &mut App, text: String, tx: &mut Tx) {
    let deliver = s.deliverer();
    let typed = text.clone();
    let started = opencode_kit::async_task::spawn_async("board-issue-search", async move {
        opencode_kit::async_task::sleep_async(SETTLE).await;
        deliver(Box::new(move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Settled(typed), tx)));
    });
    if started.is_err() {
        dispatch(s, Event::Settled(text), tx);
    }
}

fn list(s: &mut App, asked: u64, page: u32, tx: &mut Tx) {
    let Some(import) = s.kernel.slots.untracked(&BOARD_STATE).import.as_deref() else { return };
    let (project, search) = (import.project.id.clone(), import.search.text.trim().to_owned());
    let (directory, tracker) = import.place();
    let (label, assigned) = (import.label.clone(), import.assigned);
    let Some(server) = source::server(s) else { return };
    let (deliver, asked_of) = (s.deliverer(), crate::servers::runtime::active(s).clone());
    let started = opencode_kit::async_task::spawn_async("board-issues", async move {
        let res = server.task_issues(project.as_deref(), &directory, tracker, &search, label.as_deref(), assigned, page).await.map_err(|wire| {
            let message = source::git_host_error_message(&wire);
            if is_task_repository_missing(&wire) { ListError::NoRepository(message) } else { ListError::Other(message) }
        });
        deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
            if *crate::servers::runtime::active(s) == asked_of {
                dispatch(s, Event::Listed { asked, page, res }, tx);
            }
        }));
    });
    if started.is_err() {
        let res = Err(ListError::Other(opencode_i18n::t!("board.settings.gitHostsUnreachable").to_owned()));
        dispatch(s, Event::Listed { asked, page, res }, tx);
    }
}

fn import_one(s: &mut App, number: u64, tx: &mut Tx) {
    let Some(import) = s.kernel.slots.untracked(&BOARD_STATE).import.as_deref() else { return };
    let project = import.project.id.clone();
    let (directory, tracker) = import.place();
    let Some(server) = source::server(s) else { return };
    let deliver = s.deliverer();
    let started = opencode_kit::async_task::spawn_async("board-issue-import", async move {
        let res = server.import_task_issue(project.as_deref(), &directory, tracker, number).await.map(|_| ()).map_err(|wire| source::git_host_error_message(&wire));
        deliver(Box::new(move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Imported { number, res }, tx)));
    });
    if started.is_err() {
        let res = Err(opencode_i18n::t!("board.settings.gitHostsUnreachable").to_owned());
        dispatch(s, Event::Imported { number, res }, tx);
    }
}
