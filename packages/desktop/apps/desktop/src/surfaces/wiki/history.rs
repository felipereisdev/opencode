//! A page's earlier versions, or the project's deleted pages: each with when it was replaced or
//! deleted, an expandable preview and Restore, which makes it the page's newest version.

use opencode_i18n::t;
use opencode_kit::model::WikiVersion;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextStyle, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Loader};
use rune_theme_opencode::icons as ic;

use crate::App;

use super::view::Size;
use super::{Mode, Versions, WIKI_STATE};

const HEADING: TextStyle = TextStyle::new(18.0, 600.0).lh(24.0).tracking(-0.2);
const TITLE: TextStyle = TextStyle::new(13.0, 560.0).lh(18.0).tracking(-0.04);
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02).features("'tnum' 1");

pub(super) fn view(s: &App, p: &Pal, inner: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let deleted = st.mode == Mode::Deleted;
    let (heading, list) = if deleted { (t!("wiki.deleted.title"), &st.deleted) } else { (t!("wiki.history.title"), &st.versions) };
    let back = button(t!("wiki.history.back"), ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(super::leave)
        .build(&kit(p))
        .key("wiki-history-back")
        .cursor(Cursor::Pointer);
    let top = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(text(heading).key("wiki-history-title").role("heading").level(2).font(HEADING).color(p.text).truncate().shrink().min_w(0.0))
        .child(spacer())
        .child(back);
    let body = body(s, p, list, deleted, inner, Size::Small);
    col().key("wiki-history").w_full().gap(14.0).child(top).child(super::view::rule(p)).child(body)
}

/// The versions as cards `inner` wide, or where reading them stands.
pub(super) fn body(s: &App, p: &Pal, list: &Versions, deleted: bool, inner: f32, size: Size) -> El {
    match list {
        Versions::Unread | Versions::Loading => Loader::new().size(16.0).build(&kit(p)),
        Versions::Failed => text(t!("wiki.history.failed")).font(BODY).color(p.muted),
        Versions::Loaded(list) if list.is_empty() => {
            text(if deleted { t!("wiki.deleted.empty") } else { t!("wiki.history.empty") }).font(BODY).color(p.muted)
        }
        Versions::Loaded(list) => {
            let heading = if deleted { t!("wiki.deleted.title") } else { t!("wiki.history.title") };
            col().key("wiki-versions").role("list").label(heading).w_full().gap(12.0).children(list.iter().map(|version| card(s, p, version, deleted, inner, size)))
        }
    }
}

fn card(s: &App, p: &Pal, version: &WikiVersion, deleted: bool, inner: f32, size: Size) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let busy = st.busy.contains(&version.id);
    let expanded = st.expanded.contains(&version.id);
    let when = crate::surfaces::automations::format::relative_time(version.replaced, *s.now_ms);
    let when = if deleted { t!("wiki.history.deleted", when = when) } else { t!("wiki.history.replaced", when = when) };
    let title = text(version.title.clone()).font(TITLE).color(p.text);
    let number = text(t!("wiki.page.version", version = version.version.to_string())).font(META).color(p.muted);
    let when = text(when).font(META).color(p.faint);
    let head = match size {
        Size::Small => row().w_full().gap(8.0).center_y().child(title.truncate().shrink().min_w(0.0)).child(number).child(spacer()).child(when),
        Size::Touch => col().w_full().gap(4.0).child(title.w_full().wrap()).child(row().w_full().gap(12.0).flex_wrap().child(number).child(when)),
    };
    let id = version.id.clone();
    let toggle = button(if expanded { t!("wiki.history.hide") } else { t!("wiki.history.show") }, ButtonVariant::GhostMuted)
        .icon(if expanded { &ic::CHEVRON_DOWN } else { &ic::CHEVRON_RIGHT })
        .on_press(move |s: &mut App, tx: &mut Tx| super::toggle_expanded(s, &id, tx));
    let toggle = size
        .build(p, toggle)
        .key(format!("wiki-version-toggle-{}", version.id))
        .expanded(expanded)
        .cursor(Cursor::Pointer);
    let id = version.id.clone();
    let mut restore = button(t!("wiki.history.restore"), if busy { ButtonVariant::Loading } else { ButtonVariant::Neutral }).disabled(busy);
    if !busy {
        restore = restore.on_press(move |s: &mut App, tx: &mut Tx| super::restore(s, &id, tx));
    }
    let restore = size
        .build(p, restore)
        .key(format!("wiki-version-restore-{}", version.id))
        .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer });
    let mut out = col()
        .key(format!("wiki-version-{}", version.id))
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(10.0)
        .border(0.5, p.border)
        .child(head);
    if !version.summary.is_empty() {
        out = out.child(text(version.summary.clone()).font(BODY).color(p.muted).w_full().wrap());
    }
    // The chevron starts by the words above on a phone, whose button is wider than its label.
    let toggle = if size == Size::Touch { toggle.ml(-10.0) } else { toggle };
    out = out.child(row().w_full().gap(8.0).center_y().child(toggle).child(spacer()).child(restore));
    if !expanded {
        return out;
    }
    let content = if version.content.trim().is_empty() {
        text(t!("wiki.page.emptyContent")).font(META).color(p.muted)
    } else {
        crate::board::editor::markdown(s, p, &version.content, inner - 52.0)
    };
    out.child(col().key(format!("wiki-version-content-{}", version.id)).w_full().padding(12.0).radius(8.0).fill(p.layer1).child(content))
}
