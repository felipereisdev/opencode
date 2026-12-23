//! Task board: the active server's tasks in four columns. Each task runs plan → implement →
//! review → QA in one session on its own worktree branch, pausing for approval after the plan
//! and before its pull request is published (the fork's `/api/experimental/task`). Opening a
//! task shows its page: the Markdown description, comments and attachments. Settings › Board
//! holds the models the board's agents use and Jev's autopilot.

#![forbid(unsafe_code)]

mod card;
mod detail;
pub mod editor;
pub mod git_hosts;
pub mod import;
mod kind;
mod modal;
mod models;
mod plan;
mod pr;
pub mod projects;
pub mod screen;
pub mod settings;
pub mod source;
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub(super) mod story;
mod usage;
pub mod view;

use std::cell::Cell;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use opencode_kernel::{CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::client::TaskAction;
use opencode_kit::model::{BoardSettings, ModelRef, ProjectSettings, TaskAttachment, TaskComment, TaskInfo, TaskKind, TaskStage, TaskStageState, TaskStatus, WikiSettings};
use rune::{Icon, TextEdit, Tx};

use crate::{App, Route};

use source::{BgResult, Fetch};

/// Kanban glyph: three columns of cards.
pub static BOARD: Icon = Icon {
    name: "board",
    view: 16.0,
    body: r#"<rect x="1.5" y="2.5" width="3.5" height="11" rx="1" stroke="currentColor"/><rect x="6.25" y="2.5" width="3.5" height="7" rx="1" stroke="currentColor"/><rect x="11" y="2.5" width="3.5" height="9" rx="1" stroke="currentColor"/>"#,
};

pub const NEW_OVERLAY_ID: &str = "board.new";
pub const IMPORT_OVERLAY_ID: &str = "board.import";

/// The board's columns, left to right.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Column {
    Todo,
    Progress,
    Review,
    Done,
}

pub const COLUMNS: [Column; 4] = [Column::Todo, Column::Progress, Column::Review, Column::Done];

impl Column {
    /// Where `task` sits: a task with an open watched PR always stays in review until it merges
    /// or closes; stages before review are "in progress", review and QA "in review".
    /// A direct run has no stages: it stays in progress until it is ready to publish.
    pub fn of(task: &TaskInfo) -> Self {
        if task.pr_open() {
            return Self::Review;
        }
        if task.run == Some(opencode_kit::model::TaskRun::Direct) {
            return match task.status {
                TaskStatus::Todo | TaskStatus::Queued => Self::Todo,
                TaskStatus::Done => Self::Done,
                TaskStatus::AwaitingPublish | TaskStatus::Publishing => Self::Review,
                _ => Self::Progress,
            };
        }
        let late = matches!(task.stage, Some(TaskStage::Review | TaskStage::Qa) | None);
        match task.status {
            TaskStatus::Todo | TaskStatus::Queued if task.stages[0] == TaskStageState::Pending => Self::Todo,
            TaskStatus::Done => Self::Done,
            TaskStatus::AwaitingPublish | TaskStatus::Publishing => Self::Review,
            TaskStatus::AwaitingPlan => Self::Progress,
            _ if late => Self::Review,
            _ => Self::Progress,
        }
    }

    /// The column a narrow board opens on: the one nearest to done where a task needs the person,
    /// else where work goes on, else the first with a task. `None` without tasks.
    pub fn start(tasks: &[TaskInfo]) -> Option<Self> {
        [Self::Review, Self::Progress]
            .into_iter()
            .find(|column| tasks.iter().any(|task| Self::of(task) == *column && Need::of(task).is_some()))
            .or_else(|| {
                [Self::Progress, Self::Review, Self::Todo, Self::Done]
                    .into_iter()
                    .find(|column| tasks.iter().any(|task| Self::of(task) == *column))
            })
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Todo => opencode_i18n::t!("board.column.todo"),
            Self::Progress => opencode_i18n::t!("board.column.progress"),
            Self::Review => opencode_i18n::t!("board.column.review"),
            Self::Done => opencode_i18n::t!("board.column.done"),
        }
    }

    pub const fn key(self) -> &'static str {
        match self {
            Self::Todo => "todo",
            Self::Progress => "progress",
            Self::Review => "review",
            Self::Done => "done",
        }
    }
}

/// What a task needs from the person, the more urgent last.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Need {
    /// Its plan or its pull request waits for approval.
    Approval,
    /// It failed: retry it or drop it.
    Failed,
}

impl Need {
    pub fn of(task: &TaskInfo) -> Option<Self> {
        if task.status == TaskStatus::Failed {
            return Some(Self::Failed);
        }
        if task.status.awaits_approval() || (task.pr_open() && task.pull_needs_attention) {
            return Some(Self::Approval);
        }
        None
    }
}

/// The new-task dialog's choices besides its text fields.
#[derive(Clone, Debug, PartialEq)]
pub struct Draft {
    /// The project the task will belong to.
    pub directory: String,
    /// Optional task kind; nothing is preselected.
    pub kind: Option<TaskKind>,
    /// Have an agent write the functional description from the notes.
    pub describe: bool,
    /// This task's model; `None` follows the board's settings.
    pub model: Option<ModelRef>,
    /// Files uploaded into the description, attached once the task exists.
    pub files: Vec<PendingFile>,
}

/// A blob uploaded for a task that does not exist yet.
#[derive(Clone, Debug, PartialEq)]
pub struct PendingFile {
    pub blob: String,
    pub name: String,
    pub mime: String,
}

/// The open task page's tab.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Description,
    Plan,
    Comments,
    Attachments,
}

impl Tab {
    pub const ALL: [Tab; 4] = [Tab::Description, Tab::Plan, Tab::Comments, Tab::Attachments];
}

/// The open task page: which task, and its comments and attachments as last fetched.
#[derive(Clone, Debug, Default)]
pub struct Detail {
    pub id: String,
    pub tab: Tab,
    pub comments: Vec<TaskComment>,
    pub attachments: Vec<TaskAttachment>,
    pub loaded: bool,
    pub editing: bool,
    pub uploading: usize,
}

/// Settings › Board's tab.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SettingsTab {
    /// The models the board's agents use.
    #[default]
    Models,
    /// Jev, and what goes ahead without the person.
    Autopilot,
    /// The projects of the app and the repository each one's issues come from.
    Projects,
    /// The GitHub and GitLab hosts tasks publish to.
    GitHosts,
}

impl SettingsTab {
    pub const ALL: [Self; 4] = [Self::Models, Self::Autopilot, Self::Projects, Self::GitHosts];
}

/// Settings › Board as last read from the active server.
#[derive(Default)]
pub struct SettingsView {
    pub tab: SettingsTab,
    pub value: Option<BoardSettings>,
    pub loading: bool,
    pub saving: bool,
    pub key: TextEdit,
    /// The project whose model overrides the page edits; `None` edits the settings for every project.
    pub scope: Option<ProjectScope>,
    /// Whether Jev curates wiki proposals, as last read.
    pub wiki: Option<WikiSettings>,
    pub wiki_loading: bool,
    pub wiki_saving: bool,
    pub wiki_failed: bool,
    pub git_hosts: git_hosts::State,
    pub projects: projects::State,
}

/// One project's role-model overrides on Settings › Board.
#[derive(Clone, Debug, Default)]
pub struct ProjectScope {
    pub id: String,
    pub value: Option<ProjectSettings>,
    pub loading: bool,
    pub failed: bool,
}

pub struct State {
    pub fetch: Fetch,
    pub tasks: Vec<TaskInfo>,
    /// The one column a narrow board shows. The active server's first tasks choose it
    /// ([`Column::start`]); after that only the person moves it, never a poll.
    pub column: Option<Column>,
    pub draft: Option<Draft>,
    pub title: TextEdit,
    pub description: TextEdit,
    /// The open import dialog.
    pub import: Option<Box<import::Import>>,
    pub detail: Option<Detail>,
    pub edit_title: TextEdit,
    pub edit_body: TextEdit,
    pub comment: TextEdit,
    /// The new task the browser's Back left, for Forward to reopen.
    pub parked: Option<Draft>,
    /// The task the browser's Back left, whose unsent `comment` stays for when it reopens.
    pub left: Option<String>,
    /// The task `edit_title` and `edit_body` are an unsaved edit of.
    pub edit_of: Option<String>,
    /// The Markdown editors' modes and uploads, by `editor::Field`.
    pub editors: [editor::Ui; 3],
    pub settings: SettingsView,
    /// Task ids with an action in flight, so their buttons wait instead of firing twice.
    pub busy: Vec<String>,
    pub results: Arc<Mutex<Vec<BgResult>>>,
    pub has_results: Arc<AtomicBool>,
    /// When the next list request may go out, in the tick clock's seconds.
    pub next_poll: Cell<f64>,
    /// When the open task's comments and attachments are next fetched.
    pub next_detail: Cell<f64>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            fetch: Fetch::Idle,
            tasks: Vec::new(),
            column: None,
            draft: None,
            title: TextEdit::default(),
            description: TextEdit::default(),
            import: None,
            detail: None,
            edit_title: TextEdit::default(),
            edit_body: TextEdit::default(),
            comment: TextEdit::default(),
            parked: None,
            left: None,
            edit_of: None,
            editors: [editor::Ui::default(); 3],
            settings: SettingsView::default(),
            busy: Vec::new(),
            results: Arc::new(Mutex::new(Vec::new())),
            has_results: Arc::new(AtomicBool::new(false)),
            next_poll: Cell::new(0.0),
            next_detail: Cell::new(0.0),
        }
    }
}

pub(crate) static BOARD_STATE: Slot<State> = Slot::new();

fn state(s: &mut App) -> &mut State {
    s.kernel.slots.get_mut(&BOARD_STATE)
}

fn open_id(s: &App) -> Option<String> {
    s.kernel.slots.get(&BOARD_STATE).detail.as_ref().map(|d| d.id.clone())
}

/// Opens the board, or returns to the prior tab (or Home) when it is already open.
pub fn toggle(s: &mut App, tx: &mut Tx) {
    s.close_settings();
    if *s.route == Route::Board {
        if let Some(uid) = s.gestures.home_return_tab.take()
            && s.tabs.iter().any(|tab| tab.uid() == uid && s.tab_visible(tab))
        {
            s.select_tab(&uid, tx);
            return;
        }
        s.go_home(tx);
        return;
    }
    if let Some(cur) = s.current_tab() {
        *s.gestures.home_return_tab = Some(cur);
    }
    *s.route = Route::Board;
    s.kernel.slots.untracked(&BOARD_STATE).next_poll.set(0.0);
    tx.instant();
}

/// The project a new task goes to: the last one used, else the first.
pub(super) fn default_directory(s: &App) -> Option<String> {
    s.last_used_project().or_else(|| s.used_projects().into_iter().next()).map(|p| p.directory.clone())
}

pub fn pick_column(s: &mut App, column: Column, tx: &mut Tx) {
    state(s).column = Some(column);
    tx.instant();
}

// New task ------------------------------------------------------------------------------------

pub fn open_new(s: &mut App, tx: &mut Tx) {
    let Some(directory) = default_directory(s) else { return };
    let st = state(s);
    st.draft = Some(Draft { directory, kind: None, describe: true, model: None, files: Vec::new() });
    st.parked = None;
    st.editors[0] = editor::Ui::default();
    st.title = TextEdit::default();
    st.title.focused = true;
    st.description = TextEdit::default();
    tx.focus("board-new-title", false);
}

pub fn close_new(s: &mut App, tx: &mut Tx) {
    state(s).draft = None;
    opencode_kernel::AppOverlays::on_overlay_closed(s, NEW_OVERLAY_ID);
    tx.instant();
}

pub fn pick_project(s: &mut App, directory: String, tx: &mut Tx) {
    if let Some(draft) = &mut state(s).draft {
        draft.directory = directory;
    }
    tx.instant();
}

pub fn toggle_describe(s: &mut App, tx: &mut Tx) {
    if let Some(draft) = &mut state(s).draft {
        draft.describe = !draft.describe;
    }
    tx.instant();
}

pub fn set_draft_kind(s: &mut App, kind: Option<TaskKind>, tx: &mut Tx) {
    if let Some(draft) = &mut state(s).draft {
        draft.kind = kind;
    }
    tx.instant();
}

pub fn set_draft_model(s: &mut App, model: Option<ModelRef>, tx: &mut Tx) {
    if let Some(draft) = &mut state(s).draft {
        draft.model = model;
    }
    tx.instant();
}

pub fn submit_new(s: &mut App, tx: &mut Tx) {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Some(draft) = st.draft.clone() else { return };
    let title = st.title.text.trim().to_owned();
    if title.is_empty() || editor::ui(st, editor::Field::New).uploading > 0 {
        return;
    }
    let description = st.description.text.clone();
    close_new(s, tx);
    // A narrow board shows one column: the one the new task lands in.
    state(s).column = Some(Column::Todo);
    source::create(s, draft, title, description, tx);
}

// Task page -----------------------------------------------------------------------------------

pub fn open_task(s: &mut App, id: &str, tx: &mut Tx) {
    set_task(state(s), id);
    tx.instant();
}

fn set_task(st: &mut State, id: &str) {
    st.detail = Some(Detail { id: id.to_owned(), ..Detail::default() });
    if st.left.take().as_deref() != Some(id) {
        st.comment = TextEdit::default();
    }
    st.editors[1] = editor::Ui::default();
    st.editors[2] = editor::Ui::default();
    st.next_detail.set(0.0);
}

pub fn close_task(s: &mut App, tx: &mut Tx) {
    if let Some(detail) = state(s).detail.take() {
        return_to_card(s, &detail.id, tx);
    }
    tx.instant();
}

/// The narrow board comes back scrolled to its start: returns to the picked tab and task `id`'s card.
fn return_to_card(s: &App, id: &str, tx: &mut Tx) {
    if let (true, Some(column)) = (crate::surfaces::compact::on(s), s.kernel.slots.get(&BOARD_STATE).column) {
        tx.scroll_center_unless_visible_in_instant("board-columns", format!("board-tab-{}", column.key()));
        tx.scroll_center_unless_visible_in_instant(view::scroll_key(column), format!("board-card-{id}-box"));
    }
}

pub fn set_tab(s: &mut App, tab: Tab, tx: &mut Tx) {
    if let Some(detail) = &mut state(s).detail {
        detail.tab = tab;
    }
    tx.instant();
}

/// The open task, from the board's list.
pub fn open_info(s: &App) -> Option<&TaskInfo> {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let id = &st.detail.as_ref()?.id;
    st.tasks.iter().find(|t| &t.id == id)
}

pub fn start_edit(s: &mut App, tx: &mut Tx) {
    let Some(task) = open_info(s).cloned() else { return };
    let st = state(s);
    st.edit_title = TextEdit::new(&task.title);
    st.edit_body = TextEdit::new(task.description.as_deref().unwrap_or_default());
    st.edit_body.focused = true;
    st.edit_of = Some(task.id);
    st.editors[1] = editor::Ui::default();
    if let Some(detail) = &mut st.detail {
        detail.editing = true;
        detail.tab = Tab::Description;
    }
    tx.focus("board-detail-body", false);
}

pub fn cancel_edit(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    st.edit_of = None;
    if let Some(detail) = &mut st.detail {
        detail.editing = false;
    }
    tx.instant();
}

pub fn save_edit(s: &mut App, tx: &mut Tx) {
    let Some(id) = open_id(s) else { return };
    let st = s.kernel.slots.get(&BOARD_STATE);
    let title = st.edit_title.text.trim().to_owned();
    if title.is_empty() {
        return;
    }
    if editor::ui(st, editor::Field::Edit).uploading > 0 {
        return;
    }
    let body = st.edit_body.text.clone();
    cancel_edit(s, tx);
    source::update(s, &id, Some(title), Some(body), None, None, tx);
}

pub fn set_task_model(s: &mut App, id: &str, model: Option<ModelRef>, tx: &mut Tx) {
    source::update(s, id, None, None, Some(model), None, tx);
}

pub fn set_task_kind(s: &mut App, id: &str, kind: Option<TaskKind>, tx: &mut Tx) {
    source::update(s, id, None, None, None, Some(kind), tx);
}

pub fn describe(s: &mut App, id: &str, tx: &mut Tx) {
    source::describe(s, id, tx);
}

pub fn send_comment(s: &mut App, tx: &mut Tx) {
    let Some(id) = open_id(s) else { return };
    let body = s.kernel.slots.get(&BOARD_STATE).comment.text.trim().to_owned();
    if body.is_empty() {
        return;
    }
    let st = state(s);
    st.comment = TextEdit::default();
    st.editors[2].preview = false;
    source::comment(s, &id, body, tx);
}

pub fn delete_comment(s: &mut App, comment: &str, tx: &mut Tx) {
    let Some(id) = open_id(s) else { return };
    source::delete_comment(s, &id, comment, tx);
}

/// The system's file picker, then each chosen file uploaded and attached to the open task.
pub fn add_attachments(s: &mut App, tx: &mut Tx) {
    let Some(id) = open_id(s) else { return };
    let options = rune::FileDialogOptions { title: opencode_i18n::t!("board.attachment.add").into(), ..Default::default() };
    tx.pick_files(options, move |s: &mut App, result, tx: &mut Tx| {
        if let Ok(Some(handles)) = result {
            for handle in handles {
                source::attach(s, &id, handle, tx);
            }
        }
    });
}

/// A Save dialog for the attachment, then its bytes written there and shown in the file manager.
pub fn save_attachment(s: &mut App, blob: String, name: String, tx: &mut Tx) {
    let _ = s;
    let options = rune::FileDialogOptions { title: name.clone(), file_name: Some(name), ..Default::default() };
    tx.pick_save_file(options, move |s: &mut App, result, tx: &mut Tx| {
        if let Ok(Some(target)) = result {
            source::download(s, blob, target, tx);
        }
    });
}

/// A click on an attachment's link in board Markdown saves the file; false for any other link.
pub fn open_attachment_link(s: &mut App, url: &str, tx: &mut Tx) -> bool {
    if *s.route != Route::Board {
        return false;
    }
    let Some((blob, name)) = editor::reference_target(url) else { return false };
    save_attachment(s, blob, name, tx);
    true
}

pub fn delete_attachment(s: &mut App, attachment: &str, tx: &mut Tx) {
    let Some(id) = open_id(s) else { return };
    source::delete_attachment(s, &id, attachment, tx);
}

// Board actions -------------------------------------------------------------------------------

pub fn act(s: &mut App, id: &str, action: TaskAction, tx: &mut Tx) {
    source::act(s, id, action, tx);
}

pub fn start(s: &mut App, id: &str, run: &'static str, tx: &mut Tx) {
    source::start(s, id, TaskAction::Start, Some(run), tx);
}

pub fn delete(s: &mut App, id: &str, tx: &mut Tx) {
    if open_id(s).as_deref() == Some(id) {
        close_task(s, tx);
    }
    source::delete(s, id, tx);
}

pub fn open_session(s: &mut App, session_id: &str, tx: &mut Tx) {
    s.open(session_id, tx);
}

pub fn open_pr(url: &str, tx: &mut Tx) {
    crate::open_in::open_external(tx, url);
}

pub struct BoardFeature;

impl Feature<App> for BoardFeature {
    fn id(&self) -> &'static str {
        "feature.board"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&BOARD_STATE);
        builder.add_command(
            CommandEntry::<App>::from_key(
                "board.open",
                opencode_i18n::key!("board.title"),
                crate::commands::order::BOARD,
                toggle,
            )
            .section("view"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(NEW_OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    modal::view(s, p, cx)
                })
                .with_dismiss(|s, tx| {
                    close_new(s, tx);
                }),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(IMPORT_OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    import::view::view(s, p, cx)
                })
                .with_dismiss(|s, tx| {
                    import::dispatch(s, import::Event::Close, tx);
                }),
        );
        builder.schedule(crate::tick::stage::REACT_SHELL, "board.poll", source::poll);
    }
}
