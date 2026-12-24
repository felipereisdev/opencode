//! A task's pull requests, one for each repository it changed: their links, and their watched status
//! on board cards and the task's page.

use std::rc::Rc;

use opencode_i18n::t;
use opencode_kit::model::{TaskInfo, TaskPull, TaskPullRequestChecks, TaskPullRequestState, TaskRepository};
use opencode_ui::palette::Pal;
use opencode_ui::popup::{self, Item, Menu, PopupHost as _};
use rune::{Align, El, TextStyle, Tx, col, icon, row, text};
use rune_theme_opencode::icons as ic;

use crate::App;

const BADGE: TextStyle = TextStyle::new(11.0, 560.0).lh(14.0);
const NAME: TextStyle = TextStyle::new(12.0, 530.0).lh(16.0).tracking(-0.02);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();

#[derive(Clone, Copy)]
enum Tone {
    Neutral,
    Info,
    Success,
    Warning,
    Danger,
}

fn badge(p: &Pal, tone: Tone, glyph: Option<&'static rune::Icon>, words: &str) -> El {
    let (bg, fg, border) = match tone {
        Tone::Neutral => (p.layer1, p.muted, p.border),
        Tone::Info => (p.v2.info.bg, p.v2.info.fg, p.v2.info.border),
        Tone::Success => (p.v2.success.bg, p.v2.success.fg, p.v2.success.border),
        Tone::Warning => (p.v2.warning.bg, p.v2.warning.fg, p.v2.warning.border),
        Tone::Danger => (p.v2.danger.bg, p.v2.danger.fg, p.v2.danger.border),
    };
    row()
        .h(20.0)
        .px(6.0)
        .gap(4.0)
        .radius(5.0)
        .center_y()
        .fill(bg)
        .border(0.5, border)
        .children(glyph.map(|g| icon(g, 11.0).color(fg)))
        .child(text(words).font(BADGE).color(fg))
}

fn checks_badge(p: &Pal, checks: TaskPullRequestChecks, show_none: bool) -> Option<El> {
    match checks {
        TaskPullRequestChecks::Pending => Some(badge(p, Tone::Info, Some(&ic::REFRESH), t!("board.pr.checksPending"))),
        TaskPullRequestChecks::Passing => Some(badge(p, Tone::Success, Some(&ic::CIRCLE_CHECK), t!("board.pr.checksPassing"))),
        TaskPullRequestChecks::Failing => Some(badge(p, Tone::Danger, Some(&ic::CIRCLE_X), t!("board.pr.checksFailing"))),
        TaskPullRequestChecks::None if show_none => Some(badge(p, Tone::Neutral, None, t!("board.pr.checksNone"))),
        TaskPullRequestChecks::None => None,
    }
}

/// Where a task's pull requests stand as one: open while any is, merged once all are, else closed.
pub(super) fn overall(task: &TaskInfo) -> Option<TaskPullRequestState> {
    let states: Vec<TaskPullRequestState> = task.pulls().filter_map(|pull| pull.state).collect();
    if states.contains(&TaskPullRequestState::Open) {
        return Some(TaskPullRequestState::Open);
    }
    if states.contains(&TaskPullRequestState::Closed) {
        return Some(TaskPullRequestState::Closed);
    }
    // One not read yet says nothing of being merged.
    (!states.is_empty() && states.len() == task.pulls().count()).then_some(TaskPullRequestState::Merged)
}

/// A repository's pull request number, or the branch it works on.
pub(super) fn reference(repository: &TaskRepository) -> Option<String> {
    repository.pull.as_ref().and_then(TaskPull::reference).or_else(|| repository.branch.clone())
}

/// The pull requests a task published.
pub(super) enum Links {
    One { url: String, merge: bool },
    /// Each with what names it in a menu.
    Several(Vec<(String, String)>),
}

impl Links {
    pub(super) fn of(task: &TaskInfo) -> Option<Self> {
        let published: Vec<(&TaskRepository, &TaskPull)> =
            task.repositories.iter().filter_map(|repository| repository.pull.as_ref().map(|pull| (repository, pull))).collect();
        match published.as_slice() {
            [] => None,
            [(_, pull)] => Some(Self::One { url: pull.url.clone(), merge: pull.host.is_gitlab() }),
            several => Some(Self::Several(
                several
                    .iter()
                    .map(|(repository, pull)| {
                        let number = pull.reference().map(|number| format!(" {number}")).unwrap_or_default();
                        (format!("{}{number}", repository.name), pull.url.clone())
                    })
                    .collect(),
            )),
        }
    }

    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::One { merge: true, .. } => t!("board.action.openMr"),
            Self::One { merge: false, .. } => t!("board.action.openPr"),
            Self::Several(_) => t!("board.action.openPrs"),
        }
    }

    /// `menu` with an entry for each, whose ids [`Links::open_item`] opens.
    pub(super) fn items(&self, menu: Menu) -> Menu {
        match self {
            Self::One { .. } => menu.item(Item::new("pr:0", self.label()).icon(&ic::ARROW_UP_RIGHT)),
            Self::Several(links) => links.iter().enumerate().fold(menu, |menu, (i, (name, _))| {
                menu.item(Item::new(format!("pr:{i}"), name.clone()).icon(&ic::ARROW_UP_RIGHT))
            }),
        }
    }

    pub(super) fn open_item(&self, id: &str, tx: &mut Tx) {
        let Some(at) = id.strip_prefix("pr:").and_then(|at| at.parse::<usize>().ok()) else { return };
        let url = match self {
            Self::One { url, .. } => Some(url),
            Self::Several(links) => links.get(at).map(|(_, url)| url),
        };
        if let Some(url) = url {
            super::open_pr(url, tx);
        }
    }

    /// What pressing the control keyed `anchor` does: opens the one, or a menu of them.
    pub(super) fn opener(self, anchor: String) -> impl Fn(&mut App, &mut Tx) + 'static {
        let links = Rc::new(self);
        move |s: &mut App, tx: &mut Tx| {
            if matches!(*links, Self::One { .. }) {
                return links.open_item("pr:0", tx);
            }
            if s.popup().open_at(&anchor) {
                return popup::dismiss(s, tx);
            }
            let menu = links.items(Menu::new(links.label()).align(Align::End).gap(4.0));
            let links = Rc::clone(&links);
            popup::open(s, menu, anchor.clone(), tx, move |_: &mut App, picked, tx| {
                if let Some(id) = picked {
                    links.open_item(id, tx);
                }
            });
        }
    }
}

/// Compact wrapped badges for a card whose pull requests are watched, taken together.
pub(super) fn card_badges(p: &Pal, task: &TaskInfo) -> Option<El> {
    let mut items = Vec::new();
    match overall(task)? {
        TaskPullRequestState::Open => {
            let open = || task.pulls().filter(|pull| pull.open());
            // The checks that hold the task back the most speak for all.
            let checks = [TaskPullRequestChecks::Failing, TaskPullRequestChecks::Pending, TaskPullRequestChecks::Passing]
                .into_iter()
                .find(|checks| open().any(|pull| pull.checks == Some(*checks)));
            items.extend(checks.and_then(|checks| checks_badge(p, checks, false)));
            if open().any(|pull| pull.changes_requested) {
                items.push(badge(p, Tone::Warning, Some(&ic::WARNING), t!("board.pr.changesRequested")));
            }
            if open().any(|pull| pull.needs_attention) {
                items.push(badge(p, Tone::Danger, Some(&ic::OUTLINE_HEXAGONAL_WARNING), t!("board.pr.needsAttention")));
            }
        }
        TaskPullRequestState::Closed => items.push(badge(p, Tone::Danger, Some(&ic::CIRCLE_BAN_SIGN), t!("board.pr.closed"))),
        TaskPullRequestState::Merged => items.push(badge(p, Tone::Success, Some(&ic::CIRCLE_CHECK), t!("board.pr.merged"))),
    }
    if items.is_empty() {
        return None;
    }
    Some(row().key(format!("board-pr-badges-{}", task.id)).w_full().gap(6.0).flex_wrap().center_y().children(items))
}

/// Everything known of one watched pull request.
fn status(s: &App, p: &Pal, pull: &TaskPull) -> Vec<El> {
    let number = pull.reference().map(|number| text(number).font(MONO).color(p.muted));
    // Published, and not read since: its number is all there is.
    let Some(state) = pull.state else { return number.into_iter().collect() };
    let state_badge = match state {
        TaskPullRequestState::Open if pull.draft => badge(p, Tone::Neutral, Some(&ic::BRANCH), t!("board.pr.openDraft")),
        TaskPullRequestState::Open => badge(p, Tone::Info, Some(&ic::BRANCH), t!("board.pr.open")),
        TaskPullRequestState::Merged => badge(p, Tone::Success, Some(&ic::CIRCLE_CHECK), t!("board.pr.merged")),
        TaskPullRequestState::Closed => badge(p, Tone::Danger, Some(&ic::CIRCLE_BAN_SIGN), t!("board.pr.closed")),
    };
    let mut items = vec![state_badge];
    items.extend(number);
    if state == TaskPullRequestState::Open {
        items.extend(pull.checks.and_then(|checks| checks_badge(p, checks, true)));
        if pull.changes_requested {
            items.push(badge(p, Tone::Warning, Some(&ic::WARNING), t!("board.pr.changesRequested")));
        }
        if pull.needs_attention {
            items.push(badge(p, Tone::Danger, Some(&ic::OUTLINE_HEXAGONAL_WARNING), t!("board.pr.needsAttentionDetail")));
        }
    }
    if let Some(ms) = pull.checked_at {
        let ago = crate::surfaces::automations::format::relative_time(ms, *s.now_ms);
        items.push(text(t!("board.pr.checkedAt", when = ago)).font(META).color(p.muted));
    }
    items
}

/// The task page's pull request, or, for a task of several repositories, a line for each: what the
/// task does there, its branch and its pull request.
pub(super) fn detail_strip(s: &App, p: &Pal, task: &TaskInfo) -> Option<El> {
    if task.repositories.len() > 1 {
        let lines = task.repositories.iter().map(|repository| repository_line(s, p, repository));
        return Some(col().key("board-detail-repositories").w_full().gap(8.0).children(lines));
    }
    let items = status(s, p, task.pulls().next()?);
    (!items.is_empty()).then(|| row().key("board-detail-pr-strip").w_full().gap(6.0).flex_wrap().center_y().children(items))
}

fn repository_line(s: &App, p: &Pal, repository: &TaskRepository) -> El {
    let unused = repository.selected == Some(false);
    let line = row()
        .key(format!("board-detail-repository-{}", repository.directory))
        .w_full()
        .gap(8.0)
        .flex_wrap()
        .center_y()
        .child(icon(&ic::FOLDER, 14.0).color(p.icon_muted))
        .child(text(repository.name.clone()).font(NAME).color(if unused { p.muted } else { p.text }));
    let words = match repository.selected {
        Some(false) => Some(t!("board.repository.unused")),
        None if repository.branch.is_none() => Some(t!("board.repository.undecided")),
        Some(true) | None => None,
    };
    if let Some(words) = words {
        return line.child(text(words).font(META).color(p.faint));
    }
    let pull = repository.pull.as_ref().map(|pull| status(s, p, pull)).unwrap_or_default();
    line.children(repository.branch.as_ref().map(|branch| text(branch.clone()).font(MONO).color(p.muted).wrap_anywhere().shrink().min_w(0.0)))
        .children(pull)
}
