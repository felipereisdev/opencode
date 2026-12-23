//! The Proposals tab: changes agents (or the person) proposed, each with its kind, rationale and
//! origin, an expandable preview, and Accept or Reject while it waits; the Decided filter shows
//! who accepted or rejected the rest, and lets the person accept a rejected one anyway.

use opencode_i18n::t;
use opencode_kit::model::{WikiDecider, WikiProposal, WikiProposalKind, WikiProposalStatus};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextStyle, Tx, col, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Loader};
use rune_theme_opencode::icons as ic;

use crate::App;

use super::view::{Notice, notice};
use super::{Filter, WIKI_STATE};

const PILL: TextStyle = TextStyle::new(11.0, 560.0).lh(14.0);
const TITLE: TextStyle = TextStyle::new(13.0, 560.0).lh(18.0).tracking(-0.04);
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const LABEL: TextStyle = TextStyle::new(12.0, 560.0).lh(16.0);

/// Widest a proposal card grows, so its rationale stays readable on a wide window.

pub(super) fn view(s: &App, p: &Pal, width: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let list: &[WikiProposal] = match st.filter {
        Filter::Pending => &st.pending,
        Filter::Decided => match &st.decided {
            Some(list) => list,
            None => return notice(p, Notice::Loading),
        },
    };
    if list.is_empty() {
        return notice(p, if st.filter == Filter::Pending { Notice::NoProposals } else { Notice::NoDecided });
    }
    let inner = (width - 48.0).max(320.0) - 28.0;
    let cards = list.iter().map(|proposal| card(s, p, proposal, inner));
    let content = col().key("wiki-proposals").role("list").label(t!("wiki.tab.proposals")).w_full().gap(12.0).children(cards);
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

fn card(s: &App, p: &Pal, proposal: &WikiProposal, inner: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let busy = st.busy.iter().any(|b| b == &proposal.id);
    let expanded = st.expanded.iter().any(|e| e == &proposal.id);
    let title = if proposal.title.is_empty() { proposal.slug.clone() } else { proposal.title.clone() };
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(kind_pill(p, proposal.kind))
        .child(text(title).font(TITLE).color(p.text).truncate().shrink().min_w(0.0))
        .child(text(proposal.slug.clone()).font(MONO).color(p.muted).truncate().shrink().min_w(0.0))
        .child(spacer())
        .child(text(when(s, proposal.created)).font(META).color(p.faint));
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
    out = out.child(origin(p, proposal));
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
    // The decision stays by the rationale; a long preview opens below it.
    out = out.child(actions(p, proposal, busy, expanded));
    if expanded {
        out = out.child(preview(s, p, proposal, inner));
    }
    out
}

/// Who proposed it, from which session, and who decided.
fn origin(p: &Pal, proposal: &WikiProposal) -> El {
    let (glyph, words) = if proposal.by_agent { (&ic::BRAIN, t!("wiki.proposal.byAgent")) } else { (&ic::EDIT, t!("wiki.proposal.byUser")) };
    let mut line = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(row().gap(6.0).center_y().child(icon(glyph, 12.0).color(p.icon_muted)).child(text(words).font(META).color(p.muted)));
    if let Some(session) = proposal.session_id.clone() {
        line = line.child(
            button(t!("wiki.proposal.openSession"), ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .icon(&ic::SPEECH_BUBBLE)
                .on_press(move |s: &mut App, tx: &mut Tx| super::open_session(s, &session, tx))
                .build(&kit(p))
                .key(format!("wiki-proposal-session-{}", proposal.id))
                .cursor(Cursor::Pointer),
        );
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

fn actions(p: &Pal, proposal: &WikiProposal, busy: bool, expanded: bool) -> El {
    let k = &kit(p);
    let id = proposal.id.clone();
    let toggle = button(if expanded { t!("wiki.proposal.hide") } else { t!("wiki.proposal.preview") }, ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .icon(if expanded { &ic::CHEVRON_DOWN } else { &ic::CHEVRON_RIGHT })
        .on_press(move |s: &mut App, tx: &mut Tx| super::toggle_expanded(s, &id, tx))
        .build(k)
        .key(format!("wiki-proposal-toggle-{}", proposal.id))
        .expanded(expanded)
        .cursor(Cursor::Pointer);
    let mut bar = row().w_full().gap(8.0).center_y().child(toggle).child(spacer());
    if proposal.status == WikiProposalStatus::Accepted {
        return bar;
    }
    let pending = proposal.status == WikiProposalStatus::Pending;
    let id = proposal.id.clone();
    let mut reject = button(t!("wiki.proposal.reject"), ButtonVariant::Ghost).control_size(ControlSize::Small).disabled(busy);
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
        .control_size(ControlSize::Small)
        .icon(&ic::CHECK)
        .disabled(busy);
    if !busy {
        accept = accept.on_press(move |s: &mut App, tx: &mut Tx| super::accept(s, &id, tx));
    }
    if pending {
        bar = bar.child(reject.build(k).key(format!("wiki-proposal-reject-{}", proposal.id)).cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }));
    }
    bar.child(accept.build(k).key(format!("wiki-proposal-accept-{}", proposal.id)).cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }))
}
