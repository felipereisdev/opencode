//! The board's screens, for a page's history: the list, a task, its description's editor and the
//! new task's and the import's dialogs. The browser's Back leaves text behind that Forward, or opening the same task,
//! brings back; the screens' own Close and Cancel still drop it.

use rune::Tx;

use super::{BOARD_STATE, state};
use crate::App;

#[derive(Clone, Debug, PartialEq)]
pub enum Screen {
    List,
    New,
    /// The import dialog; Back drops it, so Forward shows the list.
    Import,
    Task(String),
    /// The task's description, being edited.
    Edit(String),
}

impl Screen {
    /// The list, or task `id`'s page.
    pub fn at(id: Option<String>) -> Screen {
        id.map_or(Screen::List, Screen::Task)
    }

    pub fn depth(&self) -> u8 {
        match self {
            Screen::List => 0,
            Screen::New | Screen::Import | Screen::Task(_) => 1,
            Screen::Edit(_) => 2,
        }
    }

    pub fn task(&self) -> Option<&str> {
        match self {
            Screen::Task(id) | Screen::Edit(id) => Some(id),
            Screen::List | Screen::New | Screen::Import => None,
        }
    }
}

pub fn current(s: &App) -> Screen {
    let st = s.kernel.slots.untracked(&BOARD_STATE);
    match &st.detail {
        _ if st.draft.is_some() => Screen::New,
        _ if st.import.is_some() => Screen::Import,
        Some(detail) if detail.editing => Screen::Edit(detail.id.clone()),
        Some(detail) => Screen::Task(detail.id.clone()),
        None => Screen::List,
    }
}

/// Opens `screen`; an editor whose text is gone opens as its task.
pub fn show(s: &mut App, screen: &Screen) {
    let st = state(s);
    let was_new = st.draft.is_some();
    let was_import = *screen != Screen::Import && st.import.take().is_some();
    match screen {
        Screen::New => st.draft = st.draft.take().or_else(|| st.parked.take()),
        Screen::List | Screen::Import | Screen::Task(_) | Screen::Edit(_) => {
            if let Some(draft) = st.draft.take() {
                st.parked = Some(draft);
            }
        }
    }
    match screen.task() {
        Some(id) => {
            if st.detail.as_ref().is_none_or(|detail| detail.id != id) {
                super::set_task(st, id);
            }
            let editing = matches!(screen, Screen::Edit(_)) && st.edit_of.as_deref() == Some(id);
            if let Some(detail) = &mut st.detail {
                detail.editing = editing;
                if editing {
                    detail.tab = super::Tab::Description;
                }
            }
        }
        None => {
            if let Some(detail) = st.detail.take() {
                st.left = Some(detail.id);
            }
        }
    }
    if was_new && *screen != Screen::New {
        opencode_kernel::AppOverlays::on_overlay_closed(s, super::NEW_OVERLAY_ID);
    }
    if was_import {
        opencode_kernel::AppOverlays::on_overlay_closed(s, super::IMPORT_OVERLAY_ID);
    }
}

/// [`show`], with the list back where the task was opened from.
pub fn visit(s: &mut App, screen: &Screen, tx: &mut Tx) {
    let from = current(s);
    show(s, screen);
    if let (Screen::List, Some(id)) = (screen, from.task()) {
        super::return_to_card(s, id, tx);
    }
}
