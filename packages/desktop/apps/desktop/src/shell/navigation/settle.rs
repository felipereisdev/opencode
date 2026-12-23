//! Settling a session out of the Sidebar's Active list, after T3 Code's Settle: it moves to the
//! folded Settled section and comes back when something newer happens in it. A session nobody
//! touched for a week settles on its own, so the list only holds what is being worked on.

use opencode_i18n::t;
use opencode_kit::servers::ServerKey;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{El, Tx, el, icon};
use rune_theme_opencode::icons as ic;

use super::view_model::{SectionKind, Status};
use crate::App;
use crate::session_menu::preferences::{self, SETTLE_AFTER_MS, SettleMark};
use crate::tabs::pins::{self, PinRef, PinsDoc};

/// What a row in the Active list offers: Settle, or Reopen in the Settled section.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SettleAction {
    Settle,
    Reopen,
}

impl SettleAction {
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Settle => "settle",
            Self::Reopen => "reopen",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Settle => t!("rune.navigation.rowAction.settle"),
            Self::Reopen => t!("rune.navigation.rowAction.reopen"),
        }
    }

    pub(crate) fn glyph(self) -> &'static rune::Icon {
        match self {
            Self::Settle => &ic::CHECK,
            Self::Reopen => &ic::OUTLINE_UNDO,
        }
    }
}

/// What the toast's Undo puts back.
#[derive(Clone, Debug)]
pub(crate) struct Settled {
    server: ServerKey,
    session: String,
    was: Option<SettleMark>,
    /// The pins as they were, when it was one of them.
    pins: Option<Box<PinsDoc>>,
    shown: bool,
}

/// Whether the Active list files `(server, id)` under Settled. `key_buf` is scratch for its key.
pub(super) fn is_settled(
    s: &App,
    key_buf: &mut String,
    (server, id): (&ServerKey, &str),
    status: Status,
    activity: i64,
    run_since: Option<i64>,
) -> bool {
    if !s.settings.new_navigation.settles() || matches!(status, Status::Approval | Status::Question) {
        return false;
    }
    let mark = preferences::settle_mark(super::nav_key_in(key_buf, server, id));
    // `activity` moves all through a run, so a session settled mid-run goes by when that run
    // began: it stays settled until the run ends, and a prompt sent since brings it back at once.
    let last = run_since.unwrap_or(activity);
    match mark {
        Some(SettleMark::Settled(at)) if last <= at => true,
        _ if status == Status::Working => false,
        Some(SettleMark::Reopened(at)) => s.now_minute_ms() - activity.max(at) >= SETTLE_AFTER_MS,
        _ => s.now_minute_ms() - activity >= SETTLE_AFTER_MS,
    }
}

/// Runs a row's or menu's Settle or Reopen on `(server, id)`.
pub(crate) fn run(s: &mut App, server: &ServerKey, id: &str, action: SettleAction, tx: &mut Tx) {
    // A server's clock can run ahead of this one: never mark before the session's own activity.
    let now = *s.now_ms;
    let at = super::row_actions::live_activity(s, server, id, now).max(now);
    if action == SettleAction::Reopen {
        preferences::set_settle_mark(s, server, id, Some(SettleMark::Reopened(at)), now);
        return;
    }
    let uid = crate::tabs::session_uid(server, id);
    let shown = super::archive::is_current(s, &uid);
    // With no other session to go on to, a new one opens (T3 Code's `planForwardNavigation`).
    if shown && !super::archive::select_next(s, &uid, tx) {
        s.new_session(tx);
    }
    let pin = PinRef::new(server.clone(), id);
    let doc = &pins::state(s).doc;
    let before = doc.is_pinned_on(server, id).then(|| Box::new(doc.clone()));
    if before.is_some() {
        pins::update(s, |d| d.unpin(&pin));
    }
    let was = preferences::settle_mark(&preferences::session_key(server.as_str(), id));
    preferences::set_settle_mark(s, server, id, Some(SettleMark::Settled(at)), now);
    let settled = Settled { server: server.clone(), session: id.to_owned(), was, pins: before, shown };
    crate::undo::offer_now(s, t!("rune.undo.sessionSettled"), crate::undo::Undoable::Settled(settled));
}

/// The Settled heading's button: asks before deleting every session in it.
pub(super) fn delete_all_button(p: &Pal) -> El {
    let label = t!("rune.navigation.settled.deleteAll");
    let size = super::drawer::tall(24.0);
    el().key("nav-settled-delete-all")
        .role("button")
        .label_static(label)
        .help(label)
        .focusable(true)
        .size(size, size)
        .radius(4.0)
        .center()
        .focus_inset(p)
        .cursor(rune::Cursor::Pointer)
        .hover(p.hover)
        .press(p.pressed)
        .hover_alone()
        .on_press(|s: &mut App, tx: &mut Tx| {
            let targets = deletable(s);
            crate::view::sidebar::selection::confirm_delete_settled(s, targets, tx);
        })
        .child(icon(&ic::OUTLINE_TRASH, 14.0).color(p.icon_muted))
}

/// The settled sessions a delete of them all takes: not one that still runs, itself or through a
/// subagent. Subagents listed under them go with their parents.
fn deletable(s: &App) -> Vec<(ServerKey, String)> {
    let (input, view) = super::cached_view(s);
    let Some(section) = view.sections.iter().find(|sec| sec.kind == SectionKind::Settled) else { return Vec::new() };
    let listed: rustc_hash::FxHashSet<(&str, &str)> =
        section.unread.iter().chain(section.read.iter()).map(|(server, id)| (server.as_str(), id.as_str())).collect();
    input
        .sessions
        .iter()
        .filter(|x| x.settled && x.running_children == 0 && listed.contains(&(x.server.as_str(), x.id.as_str())))
        .map(|x| (x.server.clone(), x.id.to_string()))
        .collect()
}

/// The toast's Undo: back in the list, pinned and shown again if it was.
pub(crate) fn undo(s: &mut App, settled: Settled, tx: &mut Tx) {
    let Settled { server, session, was, pins: before, shown } = settled;
    let now = *s.now_ms;
    preferences::set_settle_mark(s, &server, &session, was, now);
    if let Some(before) = before {
        let pin = PinRef::new(server.clone(), session.clone());
        pins::update(s, |d| {
            let mut after = (*before).clone();
            after.unpin(&pin);
            // Exactly where it was, unless the pins changed since; then back in its group.
            if *d == after {
                *d = *before;
                return true;
            }
            let group = before.group_of(&pin).map(|g| g.id.clone());
            group.is_some_and(|id| d.move_to_group(pin.clone(), &id)) || d.pin(pin)
        });
    }
    if shown {
        use crate::session_menu::SessionMenuHost as _;
        s.open_session(&server, &session, tx);
        return;
    }
    tx.animated();
}
