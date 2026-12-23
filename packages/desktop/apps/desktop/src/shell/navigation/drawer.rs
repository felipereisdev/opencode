//! The Active list in the narrow window's tabs drawer: the sidebar's own cards, pins first and
//! Settled folded at the end, with the open tabs the list doesn't hold (an empty draft, a session
//! hidden or archived since) between them, so none is out of reach.

use opencode_i18n::t;
use opencode_ui::palette::Pal;
use rune::{El, col, row};

use super::list::{self, SCROLL_KEY};
use super::view_model::{ListView, SectionKind};
use crate::App;
use crate::narrow::NarrowHost as _;
use crate::narrow::tabs::tab_row;
use crate::surfaces::compact::TOUCH;
use crate::view::sidebar::section_head;

const LOOSE_HEAD_H: f32 = 32.0;

/// `h`, or a finger's height in the narrow window, where the sidebar's rows are the drawer's.
pub(crate) fn tall(h: f32) -> f32 {
    if session_view::style::narrow() { h.max(TOUCH) } else { h }
}

/// The scrolling list. Built only while the drawer is on screen.
pub(crate) fn view(s: &App, p: &Pal) -> El {
    // As the sidebar's: rows build lazily, so their icons' arrival is watched here.
    let _ = &*s.appearance_state.icons;
    let (input, view) = super::cached_view(s);
    let loose = loose_tabs(s, &view);
    let loose = (!loose.is_empty()).then(|| {
        let head = row().w_full().h(LOOSE_HEAD_H).pl(section_head::PAD_START).center_y()
            .child(section_head::label(t!("titlebar.tabs").to_owned(), p.muted, false));
        let h = LOOSE_HEAD_H + loose.len() as f32 * TOUCH;
        (col().key("nav-loose-tabs").w_full().child(head).children(loose.iter().map(|uid| tab(s, p, uid))), h)
    });
    let body = list::body(s, p, &input, &view, loose);
    opencode_ui::scroller::scroller(SCROLL_KEY).hidden(col().w_full().shrink().min_h(0.0), body)
}

/// Open tab `uid` as the drawer's other lists draw it, with its close button.
pub(super) fn tab(s: &App, p: &Pal, uid: &str) -> El {
    let current = if s.settings_open() { None } else { s.current_tab_str() };
    let Some(mut tab) = s.narrow_tab(uid) else { return rune::el() };
    if let Some(draft) = s.tabs.iter().find(|t| t.is_draft() && t.uid_eq(uid)) {
        // Its first words, as the sidebar's draft rows read.
        tab.title = crate::tabs::draft_title(super::drafts::draft_text_untracked(s, &draft.id));
    }
    tab_row(s, p, &tab, current)
}

/// Every uid the drawer shows, top to bottom.
pub(crate) fn order(s: &App) -> Vec<String> {
    let (_, view) = super::cached_view(s);
    let mut out = crate::tabs::pins::visible_uids(s);
    let mut loose = Some(loose_tabs(s, &view));
    for sec in view.sections.iter().filter(|sec| sec.kind != SectionKind::Pinned) {
        if sec.kind == SectionKind::Settled {
            out.extend(loose.take().into_iter().flatten());
        }
        out.extend(sec.rows.iter().map(|r| r.uid().to_owned()));
    }
    out.extend(loose.into_iter().flatten());
    out
}

/// The open tabs neither the pins nor any section, folded ones included, hold.
fn loose_tabs(s: &App, view: &ListView) -> Vec<String> {
    s.tabs
        .iter()
        .filter(|t| s.tab_in_strip(t) && !crate::tabs::pins::holds(s, t))
        .filter(|t| {
            !view.sections.iter().any(|sec| {
                sec.rows.iter().any(|r| t.uid_eq(r.uid())) || sec.hidden_sessions.iter().any(|(server, id)| t.is(server, id))
            })
        })
        .map(crate::tabs::Tab::uid)
        .collect()
}
