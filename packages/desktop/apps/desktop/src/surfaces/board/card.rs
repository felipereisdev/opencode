//! One task card: project, title, the stage trail (plan → implement → review → QA), the branch or
//! pull request, and the one action the task waits for.

use opencode_i18n::t;
use opencode_kit::client::TaskAction;
use opencode_kit::model::{SubtaskState, TASK_STAGES, TaskDescribe, TaskInfo, TaskRun, TaskStage, TaskStageState, TaskStatus};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::button;
use rune::{Color, Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant};
use rune_theme_opencode::icons as ic;

use session_view::focus::FocusExt as _;

use crate::App;

const PROJECT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const TRAIL: TextStyle = TextStyle::new(12.0, 500.0).lh(16.0).tracking(-0.02);
const COUNT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).features("'tnum' 1");
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const ERROR: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0);

pub fn stage_label(stage: TaskStage) -> &'static str {
    match stage {
        TaskStage::Plan => t!("board.stage.plan"),
        TaskStage::Implement => t!("board.stage.implement"),
        TaskStage::Review => t!("board.stage.review"),
        TaskStage::Qa => t!("board.stage.qa"),
    }
}

pub fn status_label(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::Todo => t!("board.status.todo"),
        TaskStatus::Queued => t!("board.status.queued"),
        TaskStatus::Running => t!("board.status.running"),
        TaskStatus::AwaitingPlan => t!("board.status.awaitingPlan"),
        TaskStatus::AwaitingPublish => t!("board.status.awaitingPublish"),
        TaskStatus::Publishing => t!("board.status.publishing"),
        TaskStatus::Done => t!("board.status.done"),
        TaskStatus::Failed => t!("board.status.failed"),
    }
}

/// The trail's ink for a stage: done, under way, failed, or still ahead.
fn bar_ink(p: &Pal, state: TaskStageState, waiting: bool) -> Color {
    match state {
        TaskStageState::Succeeded => p.success,
        TaskStageState::Running => p.accent,
        TaskStageState::Failed => p.danger,
        TaskStageState::Pending if waiting => p.warning,
        TaskStageState::Pending => p.border,
    }
}

/// The status trail: what the task is doing, how many stages are done, and one bar per stage. A queued task
/// that waits for another names it; a direct run has no stages, so it shows only its status.
pub(super) fn trail(p: &Pal, task: &TaskInfo, waiting_for: Option<&TaskInfo>) -> El {
    if task.run == Some(TaskRun::Direct) {
        let label = match task.status {
            TaskStatus::Queued if waiting_for.is_some() => {
                [t!("board.status.waitingFor"), " ", waiting_for.map_or("", |dep| dep.title.as_str())].concat()
            }
            TaskStatus::Done if task.pull_draft => t!("board.stage.publishedDraft").to_owned(),
            TaskStatus::Done => t!("board.stage.published").to_owned(),
            status => format!("{} · {}", t!("board.run.directStatus"), status_label(status)),
        };
        let ink = match task.status {
            TaskStatus::Failed => p.danger,
            TaskStatus::AwaitingPublish => p.warning,
            TaskStatus::Done => p.success,
            _ => p.muted,
        };
        return col().key(format!("board-trail-{}", task.id)).w_full().label(label.clone()).child(text(label).font(TRAIL).color(ink).truncate());
    }
    let waiting = task.status.awaits_approval();
    let label = match (task.status, task.stage) {
        (TaskStatus::Queued, _) if waiting_for.is_some() => {
            [t!("board.status.waitingFor"), " ", waiting_for.map_or("", |dep| dep.title.as_str())].concat()
        }
        // A split task names the subtask it is on, and whether that subtask is in review.
        (TaskStatus::Running | TaskStatus::Failed, Some(TaskStage::Implement)) if !task.subtasks.is_empty() => match task.current_subtask() {
            Some((n, sub)) => {
                let stage = if sub.state == SubtaskState::Reviewing { TaskStage::Review } else { TaskStage::Implement };
                format!("{} {n}/{} · {}", stage_label(stage), task.subtasks.len(), status_label(task.status))
            }
            None => [stage_label(TaskStage::Implement), " · ", status_label(task.status)].concat(),
        },
        (TaskStatus::Running | TaskStatus::Failed, Some(stage)) => {
            [stage_label(stage), " · ", status_label(task.status)].concat()
        }
        (TaskStatus::Done, _) if task.pull_draft => t!("board.stage.publishedDraft").to_owned(),
        (TaskStatus::Done, _) => t!("board.stage.published").to_owned(),
        (status, _) => status_label(status).to_owned(),
    };
    let ink = match task.status {
        TaskStatus::Failed => p.danger,
        TaskStatus::AwaitingPlan | TaskStatus::AwaitingPublish => p.warning,
        TaskStatus::Done => p.success,
        _ => p.muted,
    };
    // The approval a task waits for is the next stage's gate: the bar after the last done one.
    let gate = task.stages.iter().position(|s| *s != TaskStageState::Succeeded);
    let bars = TASK_STAGES.iter().enumerate().map(|(i, stage)| {
        let state = task.stages[i];
        el().key(format!("board-trail-{}-{}", task.id, stage.key()))
            .grow(1.0)
            .h(4.0)
            .radius(2.0)
            .fill(bar_ink(p, state, waiting && gate == Some(i)))
            .help(stage_label(*stage))
    });
    col()
        .key(format!("board-trail-{}", task.id))
        .w_full()
        .gap(6.0)
        .label(format!("{label}, {}/4", task.done_stages()))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(label).font(TRAIL).color(ink).truncate())
                .child(spacer())
                .child(text(format!("{}/4", task.done_stages())).font(COUNT).color(p.muted)),
        )
        .child(row().w_full().gap(4.0).children(bars).a11y_hidden())
}

/// The action the task waits for, if any.
pub(super) fn primary(task: &TaskInfo) -> Option<(&'static str, TaskAction, ButtonVariant)> {
    Some(match task.status {
        TaskStatus::Todo => (t!("board.action.start"), TaskAction::Start, ButtonVariant::Neutral),
        TaskStatus::Failed => (t!("board.action.retry"), TaskAction::Start, ButtonVariant::Neutral),
        TaskStatus::AwaitingPlan => (t!("board.action.approvePlan"), TaskAction::Approve, ButtonVariant::Contrast),
        TaskStatus::AwaitingPublish => (t!("board.action.publish"), TaskAction::Approve, ButtonVariant::Contrast),
        TaskStatus::Queued | TaskStatus::Running => (t!("board.action.stop"), TaskAction::Stop, ButtonVariant::Ghost),
        TaskStatus::Publishing | TaskStatus::Done => return None,
    })
}

/// The Start control: a dropdown that chooses orchestrated or direct. Retry keeps the run already chosen.
pub(super) fn start_control(s: &App, p: &Pal, task: &TaskInfo, busy: bool, key: String) -> El {
    let k = &kit(p);
    if busy || task.status != TaskStatus::Todo {
        let (label, action, variant) = primary(task).unwrap_or((t!("board.action.start"), TaskAction::Start, ButtonVariant::Neutral));
        let target = task.id.clone();
        let mut b = button(label, if busy { ButtonVariant::Loading } else { variant }).control_size(ControlSize::Small).disabled(busy);
        if !busy {
            b = b.on_press(move |s: &mut App, tx: &mut Tx| super::act(s, &target, action, tx));
        }
        return b.build(k).key(key).cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer });
    }
    let anchor = key.clone();
    let open = s.popup().open_at(&anchor);
    let id = task.id.clone();
    row()
        .key(anchor.clone())
        .role("button")
        .label(t!("board.action.start"))
        .expanded(open)
        .h(28.0)
        .px(8.0)
        .gap(4.0)
        .center_y()
        .radius(6.0)
        .border(0.5, p.border)
        .fill(if open { p.pressed } else { Color::TRANSPARENT })
        .hover(if open { p.pressed } else { p.layer2 })
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .menu_button(anchor.clone(), move |s: &mut App, tx: &mut Tx| {
            let menu = Menu::new(t!("board.action.start"))
                .item(Item::new("orchestrated", t!("board.run.orchestrated")).hint(t!("board.run.orchestratedHint")))
                .item(Item::new("direct", t!("board.run.direct")).hint(t!("board.run.directHint")));
            let task = id.clone();
            popup::open(s, menu, anchor.clone(), tx, move |s: &mut App, picked, tx| {
                if let Some(run) = picked {
                    tx.instant();
                    super::start(s, &task, if run == "direct" { "direct" } else { "orchestrated" }, tx);
                }
            });
        })
        .child(text(t!("board.action.start")).font(TRAIL).color(p.text))
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}

pub fn view(s: &App, p: &Pal, task: &TaskInfo, waiting_for: Option<&TaskInfo>, project: &str, busy: bool) -> El {
    let k = &kit(p);
    let id = task.id.clone();
    let mut actions = row().w_full().gap(4.0).center_y();
    if task.status == TaskStatus::Todo {
        actions = actions.child(start_control(s, p, task, busy, format!("board-action-{id}")));
    } else if let Some((label, action, variant)) = primary(task) {
        let target = id.clone();
        let mut b = button(label, if busy { ButtonVariant::Loading } else { variant })
            .control_size(ControlSize::Small)
            .disabled(busy);
        if !busy {
            b = b.on_press(move |s: &mut App, tx: &mut Tx| super::act(s, &target, action, tx));
        }
        actions = actions.child(
            b.build(k)
                .key(format!("board-action-{id}"))
                .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }),
        );
    }
    actions = actions.child(spacer());
    for (glyph, n, what) in [(&ic::COMMENT, task.comments, t!("board.tab.comments")), (&ic::FILE_DOCUMENT, task.attachments, t!("board.tab.attachments"))] {
        if n > 0 {
            actions = actions.child(
                row()
                    .gap(3.0)
                    .center_y()
                    .px(4.0)
                    .label(format!("{n} {what}"))
                    .child(icon(glyph, 12.0).color(p.icon_muted))
                    .child(text(n.to_string()).font(COUNT).color(p.muted)),
            );
        }
    }
    if let Some(url) = task.pull_request.clone() {
        actions = actions.child(
            IconButton::new(&ic::ARROW_UP_RIGHT)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label(t!("board.action.openPr"))
                .on_press(move |_: &mut App, tx: &mut Tx| super::open_pr(&url, tx))
                .build(k)
                .key(format!("board-pr-{id}"))
                .help(t!("board.action.openPr"))
                .cursor(Cursor::Pointer),
        );
    }
    let deletable = !matches!(task.status, TaskStatus::Queued | TaskStatus::Running | TaskStatus::Publishing);
    if deletable && !busy {
        let target = id.clone();
        actions = actions.child(
            IconButton::new(&ic::OUTLINE_TRASH)
                .variant(IconButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .label(t!("board.action.delete"))
                .on_press(move |s: &mut App, tx: &mut Tx| super::delete(s, &target, tx))
                .build(k)
                .key(format!("board-delete-{id}"))
                .help(t!("board.action.delete"))
                .cursor(Cursor::Pointer),
        );
    }

    let mut lines = col()
        .w_full()
        .gap(10.0)
        .child(text(project).font(PROJECT).color(p.muted).truncate())
        .child(text(&task.title).font(TITLE).color(p.text).w_full().wrap().max_lines(3))
        .child(trail(p, task, waiting_for));
    match (task.status, &task.error) {
        (TaskStatus::Failed, Some(error)) => lines = lines.child(text(error).font(ERROR).color(p.danger).w_full().wrap().max_lines(3)),
        // A queued task with an error waits for an automatic retry: the reason, quietly.
        (TaskStatus::Queued | TaskStatus::Publishing, Some(error)) => {
            lines = lines.child(text(error).font(ERROR).color(p.muted).w_full().wrap().max_lines(2));
        }
        _ => {}
    }
    let reference = match (&task.pull_number, &task.branch) {
        (Some(number), _) => Some(format!("#{number}")),
        (None, Some(branch)) => Some(branch.clone()),
        _ => None,
    };
    if let Some(reference) = reference {
        lines = lines.child(text(reference).font(MONO).color(p.muted).w_full().truncate());
    }
    if task.describe == Some(TaskDescribe::Running) {
        lines = lines.child(
            row()
                .gap(6.0)
                .center_y()
                .child(icon(&ic::BRAIN, 12.0).color(p.accent))
                .child(text(t!("board.detail.describing")).font(ERROR).color(p.muted).wrap().shrink().min_w(0.0)),
        );
    }

    let mut card = col()
        .key(format!("board-card-{id}"))
        .w_full()
        .padding(12.0)
        .gap(12.0)
        .radius(10.0)
        .fill(p.bg_base)
        .border(0.5, p.border)
        .child(lines)
        .child(actions);
    let target = task.id.clone();
    card = card
        .role("button")
        .label(task.title.clone())
        .focus_inset(p)
        .hover(p.layer1)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App, tx: &mut Tx| super::open_task(s, &target, tx));
    card
}
