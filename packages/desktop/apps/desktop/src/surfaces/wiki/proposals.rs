//! The Proposals tab: changes agents (or the person) proposed, each with its kind, rationale and
//! origin, an expandable preview, and Accept or Reject while it waits; the Decided filter shows
//! who accepted or rejected the rest, and lets the person accept a rejected one anyway.

use opencode_i18n::t;
use opencode_kit::model::{WikiDecider, WikiProposal, WikiProposalKind, WikiProposalStatus};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextStyle, Tx, col, icon, row, spacer, text};
use rune_kit::{ButtonVariant, Loader};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::view::{Notice, Size, notice};
use super::{Filter, State, WIKI_STATE};

const PILL: TextStyle = TextStyle::new(11.0, 560.0).lh(14.0);
const TITLE: TextStyle = TextStyle::new(13.0, 560.0).lh(18.0).tracking(-0.04);
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const LABEL: TextStyle = TextStyle::new(12.0, 560.0).lh(16.0);

/// The proposals the filter lists, or why there is none to show.
pub(super) fn listed(st: &State) -> Result<&[WikiProposal], Notice> {
    match (st.filter, &st.decided) {
        (Filter::Pending, _) if st.pending.is_empty() => Err(Notice::NoProposals),
        (Filter::Pending, _) => Ok(&st.pending),
        (Filter::Decided, None) => Err(Notice::Loading),
        (Filter::Decided, Some(list)) if list.is_empty() => Err(Notice::NoDecided),
        (Filter::Decided, Some(list)) => Ok(list),
    }
}

/// `list` as cards `width` wide.
pub(super) fn cards(s: &App, p: &Pal, list: &[WikiProposal], width: f32, size: Size) -> El {
    let cards = list.iter().map(|proposal| card(s, p, proposal, width - 28.0, size));
    col().key("wiki-proposals").role("list").label(t!("wiki.tab.proposals")).w_full().gap(12.0).children(cards)
}

pub(super) fn view(s: &App, p: &Pal, width: f32) -> El {
    let list = match listed(s.kernel.slots.get(&WIKI_STATE)) {
        Ok(list) => list,
        Err(none) => return notice(p, none),
    };
    let content = cards(s, p, list, (width - 48.0).max(320.0), Size::Small);
    let body = col().w_full().px(24.0).py(20.0).child(content);
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    session_view::scroller::scroller("wiki-proposals-scroll").build::<App>(p, viewport, col().w_full().child(body))
}

fn kind_pill(p: &Pal, kind: WikiProposalKind) -> El {
    let (words, ink) = match kind {
        WikiProposalKind::Create => (t!("wiki.proposal.kind.create"), p.success),
        WikiProposalKind::Update => (t!("wiki.proposal.kind.update"), p.accent),
        WikiProposalKind::Delete => (t!("wiki.proposal.kind.delete"), p.danger),
    };
    row().h(20.0).px(7.0).radius(5.0).center_y().fill(p.layer2).child(text(words).font(PILL).color(ink))
}

fn when(s: &App, ms: i64) -> String {
    crate::surfaces::automations::format::relative_time(ms, *s.now_ms)
}

fn card(s: &App, p: &Pal, proposal: &WikiProposal, inner: f32, size: Size) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let busy = st.busy.iter().any(|b| b == &proposal.id);
    let expanded = st.expanded.iter().any(|e| e == &proposal.id);
    let title = if proposal.title.is_empty() { proposal.slug.clone() } else { proposal.title.clone() };
    let age = text(when(s, proposal.created)).font(META).color(p.faint);
    let head = match size {
        Size::Small => row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(kind_pill(p, proposal.kind))
            .child(text(title).font(TITLE).color(p.text).truncate().shrink().min_w(0.0))
            .child(text(proposal.slug.clone()).font(MONO).color(p.muted).truncate().shrink().min_w(0.0))
            .child(spacer())
            .child(age),
        Size::Touch => col()
            .w_full()
            .gap(4.0)
            .child(row().w_full().gap(8.0).center_y().pb(4.0).child(kind_pill(p, proposal.kind)).child(spacer()).child(age))
            .child(text(title).font(compact::TITLE).color(p.text).w_full().wrap())
            .child(text(proposal.slug.clone()).font(MONO).color(p.muted).w_full().wrap_anywhere()),
    };
    let mut out = col()
        .key(format!("wiki-proposal-{}", proposal.id))
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(10.0)
        .border(0.5, p.border)
        .child(head);
    if !proposal.rationale.is_empty() {
        out = out.child(text(proposal.rationale.clone()).font(BODY).color(p.text).w_full().wrap());
    }
    out = out.child(origin(p, proposal, size));
    if let Some(decision) = &proposal.decision
        && let Some(detail) = &decision.detail
    {
        // While pending, a decision is why Jev could not decide.
        let words = if proposal.status == WikiProposalStatus::Pending {
            t!("wiki.proposal.jevLeft", detail = detail.clone())
        } else {
            detail.clone()
        };
        out = out.child(note(p, &words, proposal.status == WikiProposalStatus::Pending));
    }
    let preview = expanded.then(|| preview(s, p, proposal, inner));
    match size {
        // The decision stays by the rationale; a long preview opens below it.
        Size::Small => {
            let bar = row().w_full().gap(8.0).center_y().child(toggle(p, proposal, expanded, size)).child(spacer());
            out.child(bar.children(decide(p, proposal, busy, size).into_iter().flatten())).children(preview)
        }
        // The decision comes once the changes are read, with room between saying no and yes.
        Size::Touch => {
            let [reject, accept] = decide(p, proposal, busy, size);
            out = out.child(row().w_full().ml(-10.0).child(toggle(p, proposal, expanded, size))).children(preview);
            if accept.is_none() {
                return out;
            }
            out.child(row().w_full().gap(24.0).center_y().children(reject).children(accept.map(|accept| accept.grow(1.0))))
        }
    }
}

/// Who proposed it, from which session, and who decided.
fn origin(p: &Pal, proposal: &WikiProposal, size: Size) -> El {
    let (glyph, words) = if proposal.by_agent { (&ic::BRAIN, t!("wiki.proposal.byAgent")) } else { (&ic::EDIT, t!("wiki.proposal.byUser")) };
    let mut line = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(row().gap(6.0).center_y().child(icon(glyph, 12.0).color(p.icon_muted)).child(text(words).font(META).color(p.muted)));
    if let Some(session) = proposal.session_id.clone() {
        let open = button(t!("wiki.proposal.openSession"), ButtonVariant::GhostMuted)
            .icon(&ic::SPEECH_BUBBLE)
            .on_press(move |s: &mut App, tx: &mut Tx| super::open_session(s, &session, tx));
        line = line.child(size.build(p, open).key(format!("wiki-proposal-session-{}", proposal.id)).cursor(Cursor::Pointer));
    }
    if proposal.status != WikiProposalStatus::Pending {
        let accepted = proposal.status == WikiProposalStatus::Accepted;
        let jev = proposal.decision.as_ref().is_some_and(|d| d.by == WikiDecider::Jev);
        let words = match (accepted, jev) {
            (true, true) => t!("wiki.proposal.acceptedBy.jev"),
            (true, false) => t!("wiki.proposal.acceptedBy.user"),
            (false, true) => t!("wiki.proposal.rejectedBy.jev"),
            (false, false) => t!("wiki.proposal.rejectedBy.user"),
        };
        let ink = if accepted { p.success } else { p.danger };
        line = line.child(spacer()).child(
            row()
                .gap(6.0)
                .center_y()
                .child(icon(if accepted { &ic::CIRCLE_CHECK } else { &ic::CIRCLE_X }, 12.0).color(ink))
                .child(text(words).font(META).color(p.text)),
        );
    }
    line
}

fn note(p: &Pal, words: &str, attention: bool) -> El {
    row()
        .w_full()
        .gap(8.0)
        .padding(10.0)
        .radius(8.0)
        .fill(p.layer1)
        .center_y()
        .child(icon(&ic::OUTLINE_BRAIN, 14.0).color(if attention { p.warning } else { p.icon_muted }))
        .child(text(words.to_owned()).font(META).color(p.muted).wrap().shrink().min_w(0.0))
}

fn block(p: &Pal, key: String, heading: &str, body: El) -> El {
    col()
        .key(key)
        .w_full()
        .gap(8.0)
        .child(text(heading.to_owned()).font(LABEL).color(p.muted))
        .child(col().w_full().padding(12.0).radius(8.0).fill(p.layer1).child(body))
}

/// The current page and what the proposal makes of it, one after the other.
fn preview(s: &App, p: &Pal, proposal: &WikiProposal, inner: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let width = inner - 24.0;
    let markdown = |src: &str| {
        if src.trim().is_empty() {
            text(t!("wiki.page.emptyContent")).font(META).color(p.muted)
        } else {
            crate::board::editor::markdown(s, p, src, width)
        }
    };
    let current = || match st.currents.get(&proposal.slug) {
        Some(Some(page)) => markdown(&page.content),
        Some(None) if st.currents.contains_key(&proposal.slug) && proposal.status == WikiProposalStatus::Pending => {
            row().gap(8.0).center_y().child(Loader::new().size(12.0).build(&kit(p))).child(text(t!("wiki.proposal.loadingCurrent")).font(META).color(p.muted))
        }
        _ => text(t!("wiki.page.notFound")).font(META).color(p.muted),
    };
    let proposed = || {
        let mut body = col().w_full().gap(8.0);
        if !proposal.summary.is_empty() {
            body = body.child(text(proposal.summary.clone()).font(META).color(p.muted).w_full().wrap());
        }
        body.child(markdown(&proposal.content))
    };
    let id = &proposal.id;
    let mut out = col().key(format!("wiki-proposal-preview-{id}")).w_full().gap(12.0);
    match proposal.kind {
        WikiProposalKind::Create => out = out.child(block(p, format!("wiki-proposed-{id}"), t!("wiki.proposal.proposed"), proposed())),
        WikiProposalKind::Update => {
            let current_heading = match proposal.base_version {
                Some(v) => format!("{} · {}", t!("wiki.proposal.current"), t!("wiki.page.version", version = v.to_string())),
                None => t!("wiki.proposal.current").to_owned(),
            };
            out = out
                .child(block(p, format!("wiki-current-{id}"), &current_heading, current()))
                .child(block(p, format!("wiki-proposed-{id}"), t!("wiki.proposal.proposed"), proposed()));
        }
        WikiProposalKind::Delete => {
            out = out.child(text(t!("wiki.proposal.deletes")).font(META).color(p.danger)).child(block(p, format!("wiki-current-{id}"), t!("wiki.proposal.current"), current()));
        }
    }
    out
}

fn toggle(p: &Pal, proposal: &WikiProposal, expanded: bool, size: Size) -> El {
    let id = proposal.id.clone();
    let toggle = button(if expanded { t!("wiki.proposal.hide") } else { t!("wiki.proposal.preview") }, ButtonVariant::GhostMuted)
        .icon(if expanded { &ic::CHEVRON_DOWN } else { &ic::CHEVRON_RIGHT })
        .on_press(move |s: &mut App, tx: &mut Tx| super::toggle_expanded(s, &id, tx));
    size.build(p, toggle).key(format!("wiki-proposal-toggle-{}", proposal.id)).expanded(expanded).cursor(Cursor::Pointer)
}

/// Reject and Accept, as far as the proposal can still be decided.
fn decide(p: &Pal, proposal: &WikiProposal, busy: bool, size: Size) -> [Option<El>; 2] {
    if proposal.status == WikiProposalStatus::Accepted {
        return [None, None];
    }
    let pending = proposal.status == WikiProposalStatus::Pending;
    let id = proposal.id.clone();
    let mut reject = button(t!("wiki.proposal.reject"), if size == Size::Touch { ButtonVariant::Neutral } else { ButtonVariant::Ghost }).disabled(busy);
    if !busy {
        reject = reject.on_press(move |s: &mut App, tx: &mut Tx| super::reject(s, &id, tx));
    }
    let id = proposal.id.clone();
    let mut accept = button(
        if pending { t!("wiki.proposal.accept") } else { t!("wiki.proposal.acceptAnyway") },
        match (busy, pending) {
            (true, _) => ButtonVariant::Loading,
            (false, true) => ButtonVariant::Contrast,
            (false, false) => ButtonVariant::Neutral,
        },
    )
        .icon(&ic::CHECK)
        .disabled(busy);
    if !busy {
        accept = accept.on_press(move |s: &mut App, tx: &mut Tx| super::accept(s, &id, tx));
    }
    let reject = pending.then(|| {
        size.build(p, reject).key(format!("wiki-proposal-reject-{}", proposal.id)).cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer })
    });
    let accept = size.build(p, accept).key(format!("wiki-proposal-accept-{}", proposal.id)).cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer });
    [reject, Some(accept)]
}
