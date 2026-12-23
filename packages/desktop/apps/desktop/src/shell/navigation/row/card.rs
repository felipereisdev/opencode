//! A session in the Active sidebar, as T3 Code's `SidebarThreadRow` card: the project and the
//! session's age or status; its title; the branch it works on and the logo of the provider it runs
//! on. A session with no branch keeps two lines, its logo beside the title, and one in Settled is
//! a single quiet line.

use std::borrow::Cow;
use std::hash::{Hash, Hasher};

use opencode_feature_settings::new_navigation::RowAction;
use opencode_i18n::t;
use opencode_kit::model::ModelRef;
use opencode_kit::path;
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::Pal;
use rune::{Color, El, Icon, TextStyle, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::super::row_actions::{ActionRow, ROW_END_PAD, STATUS_OVERHANG, action_bar, actions_clear, inline_actions, settle_button, visible_action_count};
use super::super::settle::SettleAction;
use super::super::view_model::{ListView, NavServer, Row, SectionKind, SessionRow, Status};
use super::{AgeBucket, TITLE};
use crate::App;
use crate::surfaces::compact::TOUCH;
use crate::view::sidebar::section_head::fade;

pub(crate) const PAD: f32 = 7.0;
const LINE_H: f32 = 18.0;
const BRANCH_H: f32 = 16.0;
const GAP: f32 = 2.0;
const SLIM_H: f32 = 28.0;
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).features("'tnum' 1");
const STATUS: TextStyle = TextStyle::new(12.0, 530.0).lh(16.0).features("'tnum' 1");
/// `#d97757`, T3 Code's `BUNDLED_LOGO_COLOR_BY_PROVIDER`.
const CLAUDE: u32 = 0xd9_77_57;

/// Lucide's `folder-git-2` (ISC), T3 Code's worktree glyph.
static WORKTREE: Icon = Icon {
    name: "folder-git",
    view: 24.0,
    body: r#"<path d="M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v5M18 19c-2.8 0-5-2.2-5-5v8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="13" cy="12" r="2" stroke="currentColor" stroke-width="2"/><circle cx="20" cy="19" r="2" stroke="currentColor" stroke-width="2"/>"#,
};

/// Lucide's `shield-question` (ISC), T3 Code's approval glyph.
static APPROVAL: Icon = Icon {
    name: "shield-question",
    view: 24.0,
    body: r#"<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3M12 17h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>"#,
};

/// What a card draws besides its session.
pub(crate) struct Card<'a> {
    pub sr: &'a SessionRow,
    pub title: &'a str,
    pub project_dir: Option<&'a str>,
    /// The project's tile.
    pub tile: El,
    /// The server's name, while the list shows it.
    pub server: Option<&'a str>,
    /// Since the last activity, or since the run began while working.
    pub age: AgeBucket,
    pub highlighted: bool,
    /// Its menu is open.
    pub marked: bool,
    pub muted: bool,
    pub has_draft: bool,
    pub actions: &'a [RowAction],
}

/// What the pinned area needs to draw its sessions as the Active list's cards.
#[derive(Clone, Copy)]
pub(crate) struct PinnedCards<'a> {
    pub view: &'a ListView,
    pub servers: &'a [NavServer],
    pub shows_server: bool,
    pub actions: &'a [RowAction],
}

/// A pinned session as a card.
#[derive(Clone)]
pub(crate) struct PinnedCard<'a> {
    pub sr: &'a SessionRow,
    pub server: Option<Cow<'a, str>>,
    pub age: AgeBucket,
    pub actions: &'a [RowAction],
}

impl<'a> PinnedCards<'a> {
    /// `None` while the list doesn't hold the session, such as one not loaded yet.
    pub fn of(self, s: &App, server: &ServerKey, id: &str) -> Option<PinnedCard<'a>> {
        let section = self.view.sections.iter().find(|sec| sec.kind == SectionKind::Pinned)?;
        let sr = section.rows.iter().find_map(|r| match r {
            Row::Session(sr) if *sr.session.id == *id && sr.session.server == *server => Some(sr),
            _ => None,
        })?;
        sr.settle?;
        Some(PinnedCard {
            sr,
            server: self.shows_server.then(|| super::items::server_name(s, self.servers, server)),
            age: age(s, sr),
            actions: self.actions,
        })
    }
}

impl Hash for PinnedCard<'_> {
    fn hash<H: Hasher>(&self, h: &mut H) {
        let info = &self.sr.session;
        (self.sr.status, self.sr.settle, self.server.as_deref(), self.age, self.actions).hash(h);
        (info.model.as_deref(), info.branch.as_deref(), info.worktree.as_deref(), &*info.project_name, info.activity).hash(h);
    }
}

/// Since the last activity, or since the run began while working.
pub(super) fn age(s: &App, sr: &SessionRow) -> AgeBucket {
    AgeBucket::of(s.now_minute_ms(), sr.session.run_since.unwrap_or(sr.session.activity))
}

/// How a card's actions show.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Reveal {
    /// In the status's place while the row is hovered.
    Hover,
    /// In the status's place, its menu being open.
    Open,
    /// Beside the status: a touch screen has no hover.
    Beside,
    /// Settle or Reopen alone, at a finger's size past the card's end: a narrow window. The
    /// other actions are in the card's menu.
    Aside,
}

/// The branch line's words: the branch, else a worktree's folder.
fn place(sr: &SessionRow) -> Option<&str> {
    sr.session.branch.as_deref().or_else(|| sr.session.worktree.as_deref().map(path::basename)).filter(|name| !name.is_empty())
}

/// Whether the session works in a worktree, not just in a folder of its project.
fn in_worktree(sr: &SessionRow, project_dir: Option<&str>) -> bool {
    sr.session
        .worktree
        .as_deref()
        .is_some_and(|dir| dir.contains("worktrees") || !project_dir.is_some_and(|root| path::contains(root, dir)))
}

pub(crate) fn height(sr: &SessionRow) -> f32 {
    if sr.settle == Some(SettleAction::Reopen) {
        return if session_view::style::narrow() { TOUCH } else { SLIM_H };
    }
    PAD * 2.0 + LINE_H * 2.0 + GAP + if place(sr).is_some() { BRANCH_H + GAP } else { 0.0 }
}

/// The padding above and below its lines.
pub(crate) fn pad(sr: &SessionRow) -> f32 {
    if sr.settle == Some(SettleAction::Reopen) { (height(sr) - LINE_H) * 0.5 } else { PAD }
}

pub(crate) fn view(p: &Pal, card: Card<'_>) -> El {
    let info = &card.sr.session;
    let reveal = match () {
        _ if session_view::style::narrow() => Reveal::Aside,
        _ if session_view::style::hover_none() => Reveal::Beside,
        _ if card.marked => Reveal::Open,
        _ => Reveal::Hover,
    };
    let target = ActionRow::of(card.sr);
    let actions = match reveal {
        Reveal::Aside => None,
        Reveal::Beside => action_bar(p, &target, card.actions),
        Reveal::Hover | Reveal::Open => inline_actions(p, card.sr, card.actions, reveal == Reveal::Open, LINE_H),
    };
    // The actions' width, kept free of the project's name.
    let actions_w = (actions_clear(visible_action_count(&target, card.actions)) - STATUS_OVERHANG).max(0.0);
    let marks = [
        card.muted.then(|| crate::view::sidebar::pins::muted_mark(p)),
        card.has_draft.then(|| crate::view::sidebar::pins::draft_mark(p)),
    ].into_iter().flatten();
    let slim = card.sr.settle == Some(SettleAction::Reopen);
    let meta = if card.highlighted { p.muted } else { p.faint };
    let title_color = match card.sr.status {
        _ if card.highlighted => p.text,
        _ if slim => p.faint,
        Status::Approval | Status::Question | Status::Failed | Status::Unread => p.text,
        Status::Working | Status::Idle => p.muted,
    };
    let title = fade(text(card.title.to_owned()).key("title").font(TITLE).color(title_color).grow(1.0).shrink().min_w(0.0), TITLE)
        .dir(rune::Direction::Auto);
    let tile = el().key("avatar").size(16.0, 16.0).center().child(card.tile);
    // Settling a finished run is as good as reading it.
    let shown = if slim && card.sr.status == Status::Unread { Status::Idle } else { card.sr.status };
    let status = trailing(p, shown, card.age, meta)
        .key("nav-row-status")
        .min_w(if matches!(reveal, Reveal::Beside | Reveal::Aside) { 0.0 } else { actions_w });
    let status = match reveal {
        _ if actions.is_none() => status,
        Reveal::Hover => status.group_opacity(1.0, 0.0),
        Reveal::Open => status.opacity(0.0),
        Reveal::Beside | Reveal::Aside => status,
    };
    // Out of flow at the card's middle, reaching into its padding, so 44 pt never grow it.
    let aside = (reveal == Reveal::Aside).then(|| settle_button(p, &target, TOUCH)).flatten().map(|button| {
        button.pin(None, Some((height(card.sr) - TOUCH) * 0.5 - pad(card.sr)), Some(-ROW_END_PAD), None)
    });
    let aside_w = if aside.is_some() { TOUCH - ROW_END_PAD } else { 0.0 };
    if slim {
        return row().key("card").grow(1.0).shrink().min_w(0.0).h(LINE_H).pr(aside_w).gap(8.0).center_y()
            .child(tile.opacity(0.4))
            .child(title)
            .children(marks)
            .child(status)
            .children(actions)
            .children(aside);
    }
    let name = match card.server {
        Some(server) => format!("{server} / {}", info.project_name),
        None => info.project_name.to_string(),
    };
    let logo = info.model.as_deref().and_then(|m| provider_logo(p, m));
    let top = row().key("line1").w_full().h(LINE_H).gap(6.0).center_y()
        .child(tile)
        .child(fade(text(name).key("project").font(META).color(meta).grow(1.0).shrink().min_w(0.0), META).dir(rune::Direction::Auto))
        .children(marks)
        .child(status)
        .children(actions);
    let stack = col().key("card").grow(1.0).shrink().min_w(0.0).pr(aside_w).gap(GAP).child(top);
    let middle = row().key("line2").w_full().h(LINE_H).gap(8.0).center_y().child(title);
    let Some(place) = place(card.sr) else { return stack.child(middle.children(logo)).children(aside) };
    let glyph = if in_worktree(card.sr, card.project_dir) { &WORKTREE } else { &ic::BRANCH };
    stack.child(middle).child(
        row().key("line3").w_full().h(BRANCH_H).gap(6.0).center_y()
            .child(el().size(16.0, 16.0).center().child(icon(glyph, 14.0).color(p.icon_faint)))
            .child(fade(text(place.to_owned()).key("branch").font(META).color(meta).grow(1.0).shrink().min_w(0.0), META))
            .children(logo),
    )
    .children(aside)
}

/// The end of a card's first line: what the session wants or does, else its age.
fn trailing(p: &Pal, status: Status, age: AgeBucket, meta: Color) -> El {
    let line = row().h(LINE_H).gap(4.0).center_y().justify_end();
    let label = |glyph: &'static Icon, label: &str, color: Color| {
        row().gap(4.0).center_y().child(icon(glyph, 14.0).color(color)).child(text(label.to_owned()).font(STATUS).color(color))
    };
    line.child(match status {
        Status::Approval => label(&APPROVAL, t!("rune.navigation.card.approval"), p.warning),
        Status::Question => label(&ic::HELP, t!("rune.navigation.card.question"), p.info),
        Status::Failed => label(&ic::OUTLINE_HEXAGONAL_WARNING, t!("rune.navigation.card.failed"), p.danger),
        Status::Unread => label(&ic::CIRCLE_CHECK, t!("rune.navigation.card.done"), p.success),
        Status::Working => row().gap(4.0).center_y()
            .child(session_view::style::activity_ring_sized(p, 14.0))
            .child(text(t!("rune.navigation.card.working")).font(STATUS).color(p.info))
            .children((age != AgeBucket::Now).then(|| text(age.format()).font(META).color(p.info))),
        Status::Idle => text(age.format()).font(META).color(meta),
    })
}

/// The logo of the provider a session runs on (`SidebarProviderStack`): 14 pt at 60%, Claude's
/// spark in its own colour.
fn provider_logo(p: &Pal, model: &ModelRef) -> Option<El> {
    let mark = opencode_ui::provider_mark::icon_for(&model.provider, None, Some(&model.id))?;
    let color = if mark.name == "claude-agent" { Color::srgb(CLAUDE) } else { p.text };
    Some(el().key("provider").size(16.0, 16.0).center().child(icon(mark, 14.0).color(color).opacity(0.6)))
}
