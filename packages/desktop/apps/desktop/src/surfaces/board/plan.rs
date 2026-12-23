//! The task page's Plan tab: how the task runs (directly, or split into subtasks) and who chose,
//! the subtasks with their state and commit, then the plan the planning agent wrote.

use opencode_i18n::t;
use opencode_kit::model::{SubtaskState, TaskInfo, TaskMode, TaskRun, TaskSubtask};
use opencode_ui::palette::{Pal, kit};
use rune::{Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const HEADING: TextStyle = TextStyle::new(13.0, 560.0).lh(18.0).tracking(-0.04);

pub fn view(s: &App, p: &Pal, task: &TaskInfo, inner: f32, touch: bool) -> El {
    let mut out = col().key("board-plan").w_full().gap(16.0).child(mode(p, task));
    if !task.subtasks.is_empty() {
        out = out.child(subtasks(p, task, touch));
    }
    match task.plan.as_deref() {
        Some(src) => out.child(col().w_full().gap(8.0).child(text(t!("board.plan.heading")).role("heading").level(2).font(HEADING).color(p.text)).child(super::editor::markdown(s, p, src, inner))),
        None if task.run == Some(TaskRun::Direct) => out,
        None => out.child(text(t!("board.plan.empty")).font(BODY).color(p.muted)),
    }
}

/// How the task runs and who chose it.
fn mode(p: &Pal, task: &TaskInfo) -> El {
    let words = if task.run == Some(TaskRun::Direct) {
        t!("board.plan.directRun").to_owned()
    } else { match &task.sizing {
        None => t!("board.plan.unsized").to_owned(),
        Some(sizing) => {
            let how = match sizing.mode {
                TaskMode::Direct => t!("board.plan.direct"),
                TaskMode::Split => t!("board.plan.split"),
            };
            let who = if sizing.by_jev {
                t!("board.plan.byJev").replace("{{detail}}", sizing.detail.as_deref().unwrap_or_default())
            } else {
                t!("board.plan.byPlanner").to_owned()
            };
            format!("{how} {who}")
        }
    } };
    row()
        .key("board-plan-mode")
        .w_full()
        .gap(8.0)
        .padding(10.0)
        .radius(8.0)
        .fill(p.layer1)
        .center_y()
        .child(icon(&ic::OUTLINE_BRAIN, 14.0).color(p.accent))
        .child(text(words).font(META).color(p.muted).wrap().shrink().min_w(0.0))
}

fn subtasks(p: &Pal, task: &TaskInfo, touch: bool) -> El {
    let done = task.subtasks.iter().filter(|sub| sub.state == SubtaskState::Succeeded).count();
    let heading = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text(t!("board.plan.subtasks")).role("heading").level(2).font(HEADING).color(p.text))
        .child(spacer())
        .child(text(format!("{done}/{}", task.subtasks.len())).font(META).color(p.muted));
    task.subtasks.iter().fold(col().key("board-plan-subtasks").w_full().gap(2.0).child(heading), |list, sub| list.child(if touch { narrow_subtask(p, sub) } else { subtask(p, sub) }))
}

fn state_label(state: SubtaskState) -> &'static str {
    match state {
        SubtaskState::Pending => t!("board.subtask.pending"),
        SubtaskState::Implementing => t!("board.subtask.implementing"),
        SubtaskState::Reviewing => t!("board.subtask.reviewing"),
        SubtaskState::Succeeded => t!("board.subtask.succeeded"),
        SubtaskState::Failed => t!("board.subtask.failed"),
    }
}

fn session_button(p: &Pal, key: String, glyph: &'static rune::Icon, label: &'static str, session: String) -> El {
    IconButton::new(glyph)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .label(label)
        .on_press(move |s: &mut App, tx: &mut Tx| super::open_session(s, &session, tx))
        .build(&kit(p))
        .key(key)
        .help(label)
        .cursor(Cursor::Pointer)
}

/// The subtask's state in its ink, with the round once it was sent back.
fn state(p: &Pal, sub: &TaskSubtask) -> El {
    let ink = match sub.state {
        SubtaskState::Succeeded => p.success,
        SubtaskState::Failed => p.danger,
        SubtaskState::Implementing | SubtaskState::Reviewing => p.accent,
        SubtaskState::Pending => p.muted,
    };
    let label = state_label(sub.state);
    let words = if sub.rounds > 1 { format!("{label} · {}", t!("board.subtask.rounds").replace("{{count}}", &sub.rounds.to_string())) } else { label.to_owned() };
    text(words).font(META).color(ink)
}

/// A subtask in a narrow window: its whole title, then its state and commit beside the buttons
/// that open its sessions.
fn narrow_subtask(p: &Pal, sub: &TaskSubtask) -> El {
    let open = |name: &str, glyph, label, session: &Option<String>| {
        session.clone().map(|session| {
            compact::icon_button(p, &format!("board-subtask-{}-{name}", sub.id), glyph, label, move |s, tx| super::open_session(s, &session, tx))
        })
    };
    let status = row()
        .w_full()
        .min_h(compact::TOUCH)
        .gap(8.0)
        .center_y()
        .child(state(p, sub))
        .children(sub.commit.as_ref().map(|commit| text(commit.clone()).font(MONO).color(p.muted)))
        .child(spacer())
        .children(open("session", &ic::SPEECH_BUBBLE, t!("board.subtask.session"), &sub.session_id))
        .children(open("review", &ic::OUTLINE_EYE, t!("board.subtask.review"), &sub.review_session_id));
    col()
        .key(format!("board-subtask-{}", sub.id))
        .w_full()
        .child(el().w_full().h(0.5).fill(p.border).a11y_hidden())
        .child(
            row()
                .w_full()
                .pt(12.0)
                .gap(4.0)
                .child(text(sub.id.clone()).font(MONO.lh(20.0)).color(p.muted).w(28.0))
                .child(text(sub.title.clone()).font(BODY).color(p.text).wrap_anywhere().grow(1.0).shrink().min_w(0.0)),
        )
        .child(status.pl(32.0))
}

fn subtask(p: &Pal, sub: &TaskSubtask) -> El {
    let mut line = row()
        .key(format!("board-subtask-{}", sub.id))
        .w_full()
        .h(36.0)
        .gap(10.0)
        .center_y()
        .child(text(sub.id.clone()).font(MONO).color(p.muted).w(28.0))
        .child(text(sub.title.clone()).font(BODY).color(p.text).truncate().grow(1.0).shrink().min_w(0.0))
        .child(state(p, sub));
    if let Some(commit) = &sub.commit {
        line = line.child(text(commit.clone()).font(MONO).color(p.muted));
    }
    if let Some(session) = sub.session_id.clone() {
        line = line.child(session_button(p, format!("board-subtask-{}-session", sub.id), &ic::SPEECH_BUBBLE, t!("board.subtask.session"), session));
    }
    if let Some(session) = sub.review_session_id.clone() {
        line = line.child(session_button(p, format!("board-subtask-{}-review", sub.id), &ic::OUTLINE_EYE, t!("board.subtask.review"), session));
    }
    line
}
