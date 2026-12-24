//! One task card: project, title, the stage trail (plan → implement → review → QA), the branch or
//! pull request, and the one action the task waits for.

use opencode_i18n::t;
use opencode_kit::client::TaskAction;
use opencode_kit::model::{SubtaskState, TASK_STAGES, TaskDescribe, TaskInfo, TaskPullRequestState, TaskRepository, TaskRun, TaskStage, TaskStageState, TaskStatus};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::button;
use rune::{Color, Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant};
use rune_theme_opencode::icons as ic;

use session_view::focus::FocusExt as _;

use crate::App;
use crate::surfaces::compact;

const PROJECT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const TRAIL: TextStyle = TextStyle::new(12.0, 500.0).lh(16.0).tracking(-0.02);
const COUNT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).features("'tnum' 1");
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const ERROR: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0);
/// The card's corners.
const RADIUS: f32 = 10.0;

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

/// Label and ink for a finished task, reflecting its watched pull requests when present.
fn done_trail(p: &Pal, task: &TaskInfo) -> (&'static str, Color) {
    // With one still open, a draft among several is not what the task waits on.
    let draft = task.pulls().next().is_some() && task.pulls().all(|pull| pull.draft);
    match super::pr::overall(task) {
        Some(TaskPullRequestState::Closed) => (t!("board.pr.closed"), p.danger),
        Some(TaskPullRequestState::Merged) => (t!("board.pr.merged"), p.success),
        Some(TaskPullRequestState::Open) if draft => (t!("board.pr.openDraft"), p.muted),
        Some(TaskPullRequestState::Open) => (t!("board.pr.open"), p.accent),
        None if draft && task.pulls().all(|pull| pull.host.is_gitlab()) => (t!("board.stage.publishedDraftMr"), p.success),
        None if draft => (t!("board.stage.publishedDraft"), p.success),
        None => (t!("board.stage.published"), p.success),
    }
}

/// The status trail: what the task is doing, how many stages are done, and one bar per stage. A queued task
/// that waits for another names it; a direct run has no stages, so it shows only its status.
pub(super) fn trail(p: &Pal, task: &TaskInfo, waiting_for: Option<&TaskInfo>) -> El {
    let fixing = task.pr_fixing();
    if task.run == Some(TaskRun::Direct) {
        let (label, ink) = if fixing {
            (
                format!("{} · {}", t!("board.pr.fixing"), status_label(task.status)),
                if task.status == TaskStatus::Queued { p.muted } else { p.accent },
            )
        } else if task.status == TaskStatus::Done {
            let (words, ink) = done_trail(p, task);
            (words.to_owned(), ink)
        } else {
            let label = match task.status {
                TaskStatus::Queued if waiting_for.is_some() => {
                    [t!("board.status.waitingFor"), " ", waiting_for.map_or("", |dep| dep.title.as_str())].concat()
                }
                status => format!("{} · {}", t!("board.run.directStatus"), status_label(status)),
            };
            let ink = match task.status {
                TaskStatus::Failed => p.danger,
                TaskStatus::AwaitingPublish => p.warning,
                _ => p.muted,
            };
            (label, ink)
        };
        return col().key(format!("board-trail-{}", task.id)).w_full().label(label.clone()).child(text(label).font(TRAIL).color(ink).truncate());
    }
    let waiting = task.status.awaits_approval();
    let (label, ink) = if fixing {
        (
            format!("{} · {}", t!("board.pr.fixing"), status_label(task.status)),
            if task.status == TaskStatus::Queued { p.muted } else { p.accent },
        )
    } else if task.status == TaskStatus::Done {
        let (words, ink) = done_trail(p, task);
        (words.to_owned(), ink)
    } else {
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
            (status, _) => status_label(status).to_owned(),
        };
        let ink = match task.status {
            TaskStatus::Failed => p.danger,
            TaskStatus::AwaitingPlan | TaskStatus::AwaitingPublish => p.warning,
            _ => p.muted,
        };
        (label, ink)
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
            // A phone has room for the short hints only.
            let hints = if compact::on(s) {
                [t!("board.run.orchestratedShort"), t!("board.run.directShort")]
            } else {
                [t!("board.run.orchestratedHint"), t!("board.run.directHint")]
            };
            let menu = Menu::new(t!("board.action.start"))
                .item(Item::new("orchestrated", t!("board.run.orchestrated")).hint(hints[0]))
                .item(Item::new("direct", t!("board.run.direct")).hint(hints[1]));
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

/// How many comments and attachments the task has, each beside its glyph.
fn counts(p: &Pal, task: &TaskInfo) -> impl Iterator<Item = El> {
    let (ink, words) = (p.icon_muted, p.muted);
    [(&ic::COMMENT, task.comments, t!("board.tab.comments")), (&ic::FILE_DOCUMENT, task.attachments, t!("board.tab.attachments"))]
        .into_iter()
        .filter(|(_, n, _)| *n > 0)
        .map(move |(glyph, n, what)| {
            row()
                .gap(3.0)
                .center_y()
                .px(4.0)
                .label(format!("{n} {what}"))
                .child(icon(glyph, 12.0).color(ink))
                .child(text(n.to_string()).font(COUNT).color(words))
        })
}

/// `lines` with the task's error, each repository's pull request or branch, and the agent writing its description.
fn facts(p: &Pal, task: &TaskInfo, mut lines: El) -> El {
    match (task.status, &task.error) {
        (TaskStatus::Failed, Some(error)) => lines = lines.child(text(error).font(ERROR).color(p.danger).w_full().wrap().max_lines(3)),
        // A queued task with an error waits for an automatic retry: the reason, quietly.
        (TaskStatus::Queued | TaskStatus::Publishing, Some(error)) => {
            lines = lines.child(text(error).font(ERROR).color(p.muted).w_full().wrap().max_lines(2));
        }
        _ => {}
    }
    lines = match task.repositories.as_slice() {
        [] => lines,
        [only] => lines.children(super::pr::reference(only).map(|words| text(words).font(MONO).color(p.muted).w_full().truncate())),
        several => several_repositories(p, several, lines),
    };
    if let Some(source) = &task.source {
        let words = format!("{} · {}#{}", t!("board.source.issue"), source.project, source.number);
        lines = lines.child(text(words).font(ERROR).color(p.muted).w_full().truncate());
    }
    if let Some(badges) = super::pr::card_badges(p, task) {
        lines = lines.child(badges);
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
    lines
}

/// What a task of several repositories is doing in each it changes; before it has a branch in any,
/// the ones it can choose from.
fn several_repositories(p: &Pal, repositories: &[TaskRepository], lines: El) -> El {
    let working: Vec<(&str, String)> = repositories
        .iter()
        .filter(|repository| repository.selected != Some(false))
        .filter_map(|repository| super::pr::reference(repository).map(|words| (repository.name.as_str(), words)))
        .collect();
    if working.is_empty() {
        let names: Vec<&str> = repositories.iter().filter(|r| r.selected != Some(false)).map(|r| r.name.as_str()).collect();
        return lines.child(text(names.join(", ")).font(ERROR).color(p.muted).w_full().truncate());
    }
    let rows = working.into_iter().map(|(name, words)| {
        row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(text(name.to_owned()).font(ERROR).color(p.text).truncate().max_w(110.0))
            .child(text(words).font(MONO).color(p.muted).truncate().grow(1.0).shrink().min_w(0.0))
    });
    lines.child(col().w_full().gap(2.0).children(rows))
}

/// The narrow board's card. Its words open the task's page; its action sits in a strip of its own
/// below, so a near miss opens nothing. Deleting is left to the task's page.
pub fn compact(s: &App, p: &Pal, task: &TaskInfo, waiting_for: Option<&TaskInfo>, project: &str, busy: bool) -> El {
    let id = &task.id;
    let mut lines = col()
        .w_full()
        .gap(10.0)
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(text(project).font(PROJECT).color(p.muted).truncate().grow(1.0).shrink().min_w(0.0))
                .children(task.kind.map(|k| super::kind::badge(p, k)))
                .children(
                    task.usage
                        .as_ref()
                        .and_then(super::usage::card_label)
                        .map(|label| text(label).font(COUNT).color(p.muted).px(2.0)),
                )
                .children(counts(p, task)),
        )
        .child(text(&task.title).font(TITLE).color(p.text).w_full().wrap().max_lines(3))
        .child(trail(p, task, None));
    // The trail cuts its label to one line: the task it waits for gets lines of its own.
    if let (TaskStatus::Queued, Some(dep)) = (task.status, waiting_for) {
        let words = [t!("board.status.waitingFor"), " ", &dep.title].concat();
        lines = lines.child(text(words).font(ERROR).color(p.muted).w_full().wrap().max_lines(3));
    }
    lines = facts(p, task, lines);

    let action = primary(task).map(|(_, action, _)| {
        let control = start_control(s, p, task, busy, format!("board-action-{id}")).h(compact::TOUCH);
        match action {
            // Stopping work is not the way forward: it keeps to its own width, at the end.
            TaskAction::Stop => row().grow(1.0).child(spacer()).child(control.px(20.0).border(0.5, p.border)),
            _ => control.grow(1.0).center(),
        }
    });
    let pr = super::pr::Links::of(task).map(|links| {
        let key = format!("board-pr-{id}");
        let (open_label, open) = (links.label(), links.opener(key.clone()));
        if action.is_some() {
            return compact::icon_button(p, &key, &ic::ARROW_UP_RIGHT, open_label, open);
        }
        button(open_label, ButtonVariant::Neutral)
            .icon(&ic::ARROW_UP_RIGHT)
            .on_press(open)
            .build(&kit(p))
            .key(key)
            .h(compact::TOUCH)
            .grow(1.0)
            .cursor(Cursor::Pointer)
    });
    let strip: Vec<El> = action.into_iter().chain(pr).collect();

    let target = id.clone();
    let foot = if strip.is_empty() { RADIUS } else { 0.0 };
    let open = col()
        .key(format!("board-card-{id}"))
        .role("button")
        .label([task.title.as_str(), ", ", status_label(task.status)].concat())
        .w_full()
        .padding(12.0)
        .corners([RADIUS, RADIUS, foot, foot])
        .focus_inset(p)
        .hover(p.layer1)
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App, tx: &mut Tx| super::open_task(s, &target, tx))
        .child(lines)
        // A card as tall as the one beside it keeps its action along its foot.
        .grow(1.0);
    col()
        .key(format!("board-card-{id}-box"))
        .w_full()
        .radius(RADIUS)
        .fill(p.bg_base)
        .border(0.5, p.border)
        .child(open)
        .children((!strip.is_empty()).then(|| row().w_full().px(12.0).pb(12.0).gap(8.0).center_y().children(strip)))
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
    actions = actions.children(counts(p, task));
    if let Some(links) = super::pr::Links::of(task) {
        let key = format!("board-pr-{id}");
        let open_label = links.label();
        actions = actions.child(
            IconButton::new(&ic::ARROW_UP_RIGHT)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label(open_label)
                .on_press(links.opener(key.clone()))
                .build(k)
                .key(key)
                .help(open_label)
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

    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text(project).font(PROJECT).color(p.muted).truncate().grow(1.0).shrink().min_w(0.0))
        .children(task.kind.map(|k| super::kind::badge(p, k)))
        .children(
            task.usage
                .as_ref()
                .and_then(super::usage::card_label)
                .map(|label| text(label).font(COUNT).color(p.muted)),
        );
    let mut lines = col()
        .w_full()
        .gap(10.0)
        .child(head)
        .child(text(&task.title).font(TITLE).color(p.text).w_full().wrap().max_lines(3))
        .child(trail(p, task, waiting_for));
    lines = facts(p, task, lines);

    let mut card = col()
        .key(format!("board-card-{id}"))
        .w_full()
        .padding(12.0)
        .gap(12.0)
        .radius(RADIUS)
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
