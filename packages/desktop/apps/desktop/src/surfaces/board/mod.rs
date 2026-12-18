//! Task board: the active server's tasks in four columns. Each task runs plan → implement →
//! review → QA in one session on its own worktree branch, pausing for approval after the plan
//! and before its pull request is published (the fork's `/api/experimental/task`).

#![forbid(unsafe_code)]

mod card;
pub mod source;
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub(super) mod story;
pub mod view;

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use opencode_kernel::{CommandEntry, Feature, KernelBuilder, Slot};
use opencode_kit::client::TaskAction;
use opencode_kit::model::{TaskInfo, TaskStage, TaskStageState, TaskStatus};
use rune::{Icon, TextEdit, Tx};

use crate::{App, Route};

use source::{BgResult, Fetch};

/// Kanban glyph: three columns of cards.
pub static BOARD: Icon = Icon {
    name: "board",
    view: 16.0,
    body: r#"<rect x="1.5" y="2.5" width="3.5" height="11" rx="1" stroke="currentColor"/><rect x="6.25" y="2.5" width="3.5" height="7" rx="1" stroke="currentColor"/><rect x="11" y="2.5" width="3.5" height="9" rx="1" stroke="currentColor"/>"#,
};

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
    /// Where `task` sits: stages before review are "in progress", review and QA "in review".
    pub fn of(task: &TaskInfo) -> Self {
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

/// The new-task form above the columns.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Form {
    #[default]
    Closed,
    /// Open on `directory`, the project the task will belong to.
    Open { directory: String },
}

pub struct State {
    pub fetch: Fetch,
    pub tasks: Vec<TaskInfo>,
    pub form: Form,
    pub title: TextEdit,
    pub description: TextEdit,
    /// Task ids with an action in flight, so their buttons wait instead of firing twice.
    pub busy: Vec<String>,
    pub results: Arc<Mutex<Vec<BgResult>>>,
    pub has_results: Arc<AtomicBool>,
    /// When the next list request may go out, in the tick clock's seconds.
    pub next_poll: std::cell::Cell<f64>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            fetch: Fetch::Idle,
            tasks: Vec::new(),
            form: Form::Closed,
            title: TextEdit::default(),
            description: TextEdit::default(),
            busy: Vec::new(),
            results: Arc::new(Mutex::new(Vec::new())),
            has_results: Arc::new(AtomicBool::new(false)),
            next_poll: std::cell::Cell::new(0.0),
        }
    }
}

pub(crate) static BOARD_STATE: Slot<State> = Slot::new();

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
fn default_directory(s: &App) -> Option<String> {
    s.last_used_project().or_else(|| s.projects.first()).map(|p| p.directory.clone())
}

pub fn open_form(s: &mut App, tx: &mut Tx) {
    let Some(directory) = default_directory(s) else { return };
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.form = Form::Open { directory };
    st.title = TextEdit::default();
    st.title.focused = true;
    st.description = TextEdit::default();
    tx.focus("board-form-title", false);
}

pub fn close_form(s: &mut App, tx: &mut Tx) {
    s.kernel.slots.get_mut(&BOARD_STATE).form = Form::Closed;
    tx.instant();
}

pub fn pick_project(s: &mut App, directory: String, tx: &mut Tx) {
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    if let Form::Open { directory: current } = &mut st.form {
        *current = directory;
    }
    tx.instant();
}

pub fn submit_form(s: &mut App, tx: &mut Tx) {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Form::Open { directory } = &st.form else { return };
    let title = st.title.text.trim().to_owned();
    if title.is_empty() {
        return;
    }
    let (directory, description) = (directory.clone(), st.description.text.clone());
    let model = s.composer_ext.pickers.fallback_model();
    s.kernel.slots.get_mut(&BOARD_STATE).form = Form::Closed;
    source::create(s, directory, title, description, model, tx);
}

pub fn act(s: &mut App, id: &str, action: TaskAction, tx: &mut Tx) {
    source::act(s, id, action, tx);
}

pub fn delete(s: &mut App, id: &str, tx: &mut Tx) {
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
        builder.schedule(crate::tick::stage::REACT_SHELL, "board.poll", source::poll);
    }
}
