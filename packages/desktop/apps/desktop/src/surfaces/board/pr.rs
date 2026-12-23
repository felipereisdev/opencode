//! Watched pull request status badges for board cards and the task detail summary.

use opencode_i18n::t;
use opencode_kit::model::{TaskInfo, TaskPullRequestChecks, TaskPullRequestState};
use opencode_ui::palette::Pal;
use rune::{El, TextStyle, icon, row, text};
use rune_theme_opencode::icons as ic;

use crate::App;

const BADGE: TextStyle = TextStyle::new(11.0, 560.0).lh(14.0);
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

/// Compact wrapped badges for a card whose pull request is watched.
pub(super) fn card_badges(p: &Pal, task: &TaskInfo) -> Option<El> {
    let state = task.pull_state?;
    let mut items = Vec::new();
    match state {
        TaskPullRequestState::Open => {
            if let Some(checks) = task.pull_checks.and_then(|c| checks_badge(p, c, false)) {
                items.push(checks);
            }
            if task.pull_changes_requested {
                items.push(badge(p, Tone::Warning, Some(&ic::WARNING), t!("board.pr.changesRequested")));
            }
            if task.pull_needs_attention {
                items.push(badge(p, Tone::Danger, Some(&ic::OUTLINE_HEXAGONAL_WARNING), t!("board.pr.needsAttention")));
            }
        }
        TaskPullRequestState::Closed => {
            items.push(badge(p, Tone::Danger, Some(&ic::CIRCLE_BAN_SIGN), t!("board.pr.closed")));
        }
        TaskPullRequestState::Merged => {
            items.push(badge(p, Tone::Success, Some(&ic::CIRCLE_CHECK), t!("board.pr.merged")));
        }
    }
    if items.is_empty() {
        return None;
    }
    Some(row().key(format!("board-pr-badges-{}", task.id)).w_full().gap(6.0).flex_wrap().center_y().children(items))
}

/// Full watched-PR status strip for the task detail page (wide and narrow summaries).
pub(super) fn detail_strip(s: &App, p: &Pal, task: &TaskInfo) -> Option<El> {
    let state = task.pull_state?;
    let state_badge = match state {
        TaskPullRequestState::Open if task.pull_draft => badge(p, Tone::Neutral, Some(&ic::BRANCH), t!("board.pr.openDraft")),
        TaskPullRequestState::Open => badge(p, Tone::Info, Some(&ic::BRANCH), t!("board.pr.open")),
        TaskPullRequestState::Merged => badge(p, Tone::Success, Some(&ic::CIRCLE_CHECK), t!("board.pr.merged")),
        TaskPullRequestState::Closed => badge(p, Tone::Danger, Some(&ic::CIRCLE_BAN_SIGN), t!("board.pr.closed")),
    };
    let mut items = vec![state_badge];
    if let Some(number) = task.pull_number {
        items.push(text(format!("#{number}")).font(MONO).color(p.muted));
    }
    if state == TaskPullRequestState::Open {
        if let Some(checks) = task.pull_checks.and_then(|c| checks_badge(p, c, true)) {
            items.push(checks);
        }
        if task.pull_changes_requested {
            items.push(badge(p, Tone::Warning, Some(&ic::WARNING), t!("board.pr.changesRequested")));
        }
        if task.pull_needs_attention {
            items.push(badge(p, Tone::Danger, Some(&ic::OUTLINE_HEXAGONAL_WARNING), t!("board.pr.needsAttentionDetail")));
        }
    }
    if let Some(ms) = task.pull_checked_at {
        let ago = crate::surfaces::automations::format::relative_time(ms, *s.now_ms);
        items.push(text(t!("board.pr.checkedAt", when = ago)).font(META).color(p.muted));
    }
    Some(row().key("board-detail-pr-strip").w_full().gap(6.0).flex_wrap().center_y().children(items))
}
