//! The narrow titlebar's tabs (`titlebar.tsx:581-706`, `titlebar.css:32-107`): one trigger in
//! place of Search and the tab strip, showing the open tab's avatar, title and the tab
//! count, which opens a drawer of the app's places, every tab (or the host's sessions), New
//! session, Search, Settings and Help.

use opencode_i18n::t;
use rune::{Cursor, El, Icon, PointerPress, TextStyle, Tx, col, el, icon, row, text};

/// `sessions-stack` (`packages/ui/src/icons/catalog.ts:393`, `titlebar.tsx:796,879`, `opencode#66594`).
static SESSIONS_STACK: Icon = Icon {
    name: "sessions-stack",
    view: 16.0,
    body: r#"<path d="M3.5 3.5H12.5M1.5 5.5V12.5H14.5V5.5H12.5H3.5H1.5Z" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor"/>"#,
};

/// Matches `apps/desktop/src/shell/view/tab_strip.rs::DRAFT_PENCIL` (`DraftTabItem`).
static DRAFT_PENCIL: Icon = Icon {
    name: "draft-pencil",
    view: 16.0,
    body: r#"<path d="M9.00002 13.5H14M2.60419 10.9167V13.3958H5.08335L13.3959 5.08333L10.9167 2.60416L2.60419 10.9167Z" stroke="currentColor"/>"#,
};
use rune_theme_opencode::icons as ic;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::style::{INSTANT, activity_ring, tab_busy_glyph};
use opencode_ui::tab::TabExt;

use crate::host::{NarrowHost, NarrowTab, NarrowTabStatus, Place};
use crate::machine::{LANDSCAPE_HEIGHT_BREAKPOINT, TabsEvent};

/// The drawer's rows' 13 / 16 at 440.
const ROW: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0);
/// A tab's title in the drawer (`tab-title`: 530, `text-base`).
const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);

/// A place's name: Portuguese's "Automações" fits a fifth of a 380 pt window.
const PLACE: TextStyle = TextStyle::new(11.0, 500.0).lh(14.0);

/// The least a finger hits reliably.
const TARGET: f32 = 44.0;
const TILE_H: f32 = 52.0;
/// The narrowest window whose foot row holds the places and the actions, in any language checked.
const LOW_W: f32 = 560.0;
const GAP: f32 = 8.0;

pub const SHEET: &str = "narrow-tabs-sheet";

/// Toggles the narrow tabs drawer open or closed.
pub fn toggle_tabs_drawer(host: &mut dyn NarrowHost, tx: &mut Tx) {
    let open = !host.narrow_state().tabs.is_open();
    crate::tabs_drawer(host, TabsEvent::Changed { open }, tx);
}

fn press_new_session(host: &mut dyn NarrowHost, tx: &mut Tx) {
    host.new_session(tx);
    crate::tabs_drawer(host, TabsEvent::Close, tx);
}

fn press_search(host: &mut dyn NarrowHost, tx: &mut Tx) {
    crate::tabs_drawer(host, TabsEvent::Close, tx);
    host.open_session_search(tx);
}

fn press_settings(host: &mut dyn NarrowHost, tx: &mut Tx) {
    let now = host.clock();
    crate::tabs_drawer(host, TabsEvent::SettingsRequested { now }, tx);
}

fn press_help(host: &mut dyn NarrowHost, tx: &mut Tx) {
    crate::tabs_drawer(host, TabsEvent::Close, tx);
    harness_log::open_url(tx, "https://opencode.ai/desktop-feedback");
}

fn pick_place(host: &mut dyn NarrowHost, place: Place, tx: &mut Tx) {
    host.open_place(place, tx);
    crate::tabs_drawer(host, TabsEvent::Close, tx);
}

fn pick_tab(host: &mut dyn NarrowHost, uid: &str, tx: &mut Tx) {
    host.select_tab(uid, tx);
    crate::tabs_drawer(host, TabsEvent::Close, tx);
}

fn close_tab(host: &mut dyn NarrowHost, uid: &str, tx: &mut Tx) {
    host.close_tab(uid, tx);
}

fn open_tab_menu(host: &mut dyn NarrowHost, uid: &str, press: PointerPress, tx: &mut Tx) {
    host.open_tab_menu(uid, press, tx);
}

/// `mobile-tabs-trigger`: 28 tall, `px-2 gap-2`, 6 pt corners; the layer-02 wash under the
/// hover overlay while its drawer is open.
pub fn trigger<H: NarrowHost + 'static>(s: &H, p: &Pal) -> El {
    let current = s.current_tab_uid();
    let (tab, avatar) = match current.as_deref().and_then(|uid| s.narrow_tab_with_avatar(p, uid)) {
        Some((tab, avatar)) => (Some(tab), avatar),
        None => (None, None),
    };
    let place = s.routed_place();
    let lead = match (&tab, avatar) {
        (None, _) => icon(place.map_or(&SESSIONS_STACK, |place| s.place_icon(place)), 16.0).color(p.icon),
        (Some(t), _) if t.is_draft => icon(&ic::EDIT, 16.0).color(p.icon),
        (Some(_), Some(avatar)) => avatar,
        (Some(t), None) => s.tab_avatar(p, &t.uid),
    };
    let title = match &tab {
        None => place.map_or(t!("command.session.new"), Place::label).to_owned(),
        Some(t) => t.title.clone(),
    };
    let busy = tab.as_ref().is_some_and(|t| !t.is_draft && t.status == Some(NarrowTabStatus::Busy));
    let open = s.narrow_state().tabs.is_open();
    let mut b = row()
        .key("narrow-tabs-trigger")
        .role("button")
        .label_static(t!("titlebar.tabs"))
        .expanded(open)
        .h(28.0)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .no_window_drag()
        .on_press(|s: &mut H, tx: &mut Tx| toggle_tabs_drawer(s, tx))
        .children(open.then(|| wash(p.hover, 6.0)))
        .child(row().key("avatar").size(16.0, 16.0).center().child(lead))
        .child(text(title).key("title").font(ROW).color(p.text).truncate().grow(1.0).shrink().min_w(0.0))
        .children(busy.then(|| activity_ring(p)))
        // A drawer of sessions holds more than the open tabs, so their count would mislead.
        .child(if s.lists_sessions() {
            icon(&ic::CHEVRON_DOWN, 16.0).key("chevron").color(p.icon_muted)
        } else {
            text(s.tab_count().to_string()).key("count").font(ROW).color(p.muted)
        });
    if open {
        b = b.fill(p.layer2);
    }
    b
}

/// The drawer's contents: the app's places, the list, then New session, Search, Settings and
/// Help. Only the list scrolls. A window `win_h` tall, too low for a row above the list and one
/// below it (a phone on its side), puts both in one row at the foot.
pub fn drawer<H: NarrowHost + 'static>(s: &H, p: &Pal, win_h: f32) -> El {
    let list = if s.lists_sessions() { s.session_list(p) } else { open_tabs(s, p) };
    let low = win_h < LANDSCAPE_HEIGHT_BREAKPOINT && s.narrow_state().at_least(LOW_W);
    let foot = row().key("narrow-tabs-foot").w_full().min_h(TARGET + 9.0).pt(8.0).gap(GAP).center_y().child(
        el().key("rule").pin(Some(0.0), Some(0.0), Some(0.0), None).h(s.chrome().hairline).fill(p.border_muted).a11y_hidden(),
    );
    let content = col().key("narrow-tabs-drawer").w_full().gap(8.0).shrink().min_h(0.0);
    if low {
        return content.child(list).child(foot.child(places(s, p, true)).children(actions::<H>(p, if s.narrow_state().sm() { New::Named } else { New::Icon })));
    }
    content.child(places(s, p, false)).child(list).child(foot.children(actions::<H>(p, New::Wide)))
}

/// Every open tab, pinned ones first.
fn open_tabs<H: NarrowHost + 'static>(s: &H, p: &Pal) -> El {
    let current = s.current_tab_uid();
    let all_tabs = s.narrow_tabs();
    let pinned_count = all_tabs.iter().take_while(|t| t.pinned).count();
    let has_unpinned = pinned_count < all_tabs.len();
    let mut tabs = col().key("narrow-tabs-list").w_full().gap(2.0);
    for (i, t) in all_tabs.iter().enumerate() {
        if i == pinned_count && pinned_count > 0 && has_unpinned {
            tabs = tabs.child(
                el().key("narrow-tabs-pinned-rule")
                    .w_full()
                    .h(s.chrome().hairline)
                    .my(4.0)
                    .fill(p.border_muted)
                    .a11y_hidden(),
            );
        }
        tabs = tabs.child(tab_row(s, p, t, current.as_deref()));
    }
    // The drawer's vertical tab strip: no bar, as Desktop hides it (`no-scrollbar`, `tab-strip.tsx:629`).
    opencode_ui::scroller::scroller("narrow-tabs-scroll").hidden(col().w_full().shrink().min_h(0.0), tabs)
}

/// The app's places, the current one on the pressed wash, icon over label: equal tiles, or, in a
/// `low` window whose row they share with the actions, shorter ones as wide as each needs.
fn places<H: NarrowHost + 'static>(s: &H, p: &Pal, low: bool) -> El {
    let current = s.routed_place().filter(|_| !s.settings_open());
    let tiles = Place::ALL.map(|place| {
        let on = current == Some(place);
        let tile = if low { col().gap(2.0).px(6.0).h(TARGET) } else { col().gap(4.0).h(TILE_H).grow(1.0).flex_basis(0.0).min_w(0.0) };
        tile.key(place.key())
            .role("button")
            .label_static(place.label())
            .focus_selected(on)
            .center()
            .radius(8.0)
            .fill(if on { p.pressed } else { rune::Color::TRANSPARENT })
            .hover(if on { p.pressed } else { p.hover })
            .press(p.pressed)
            .focus_inset(p)
            .hover_motion(INSTANT, INSTANT)
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut H, tx: &mut Tx| pick_place(s, place, tx))
            .child(icon(s.place_icon(place), 18.0).color(if on { p.icon } else { p.icon_muted }))
            .child(text(place.label()).font(PLACE).color(if on { p.text } else { p.muted }))
    });
    let bar = row().key("narrow-places").gap(4.0).children(tiles);
    if low { bar.grow(1.0).justify_between() } else { bar.w_full() }
}

/// The foot row's New session button.
#[derive(Clone, Copy)]
enum New {
    /// Named, taking the row's spare room.
    Wide,
    Named,
    Icon,
}

/// New session, then Search, Settings and Help as icons.
fn actions<H: NarrowHost + 'static>(p: &Pal, new: New) -> [El; 4] {
    let named = |el: El| {
        el.px(12.0).gap(8.0).child(text(t!("command.session.new")).font(TITLE).color(p.text).truncate().shrink().min_w(0.0))
    };
    let button = action(p, "narrow-tabs-new", &ic::PLUS, t!("command.session.new")).fill(p.layer2);
    let new = match new {
        New::Wide => named(button).grow(1.0).shrink().min_w(0.0),
        New::Named => named(button),
        New::Icon => button,
    };
    [
        new.on_press(|s: &mut H, tx: &mut Tx| press_new_session(s, tx)),
        action(p, "narrow-tabs-search", &ic::MAGNIFYING_GLASS, t!("command.session.search"))
            .on_press(|s: &mut H, tx: &mut Tx| press_search(s, tx)),
        action(p, "narrow-tabs-settings", &ic::SETTINGS_GEAR, t!("sidebar.settings"))
            .on_press(|s: &mut H, tx: &mut Tx| press_settings(s, tx)),
        action(p, "narrow-tabs-help", &ic::HELP, t!("sidebar.help")).on_press(|s: &mut H, tx: &mut Tx| press_help(s, tx)),
    ]
}

/// A 44 pt button holding `glyph`.
fn action(p: &Pal, key: &'static str, glyph: &'static Icon, label: &'static str) -> El {
    row()
        .key(key)
        .role("button")
        .label_static(label)
        .min_w(TARGET)
        .h(TARGET)
        .center()
        .radius(8.0)
        .focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .hover_motion(INSTANT, INSTANT)
        .cursor(Cursor::Pointer)
        .child(icon(glyph, 16.0).color(p.icon))
}

/// One tab in the drawer (`TitlebarTabStrip` vertical in `mobile-tabs-drawer`): 44 tall, `px-1.5
/// gap-1.5`, its avatar and title at 530, the 44 pt close button always showing at its end, the
/// open tab on the pressed wash.
pub fn tab_row<H: NarrowHost + 'static>(s: &H, p: &Pal, t: &NarrowTab, current: Option<&str>) -> El {
    let uid = t.uid.clone();
    let active = current == Some(uid.as_str());
    let lead = if t.is_draft { icon(&ic::EDIT, 16.0).color(p.icon) } else { s.tab_avatar(p, &uid) };
    // Mixed servers' tabs, in strip order, with no server badge (`TitlebarTabStrip`).
    let title = t.title.clone();
    let status = t.status.filter(|_| !active);
    // Trust host's Settings-aware `has_draft` so an open session covered by Settings still shows its pencil.
    let show_draft = t.has_draft;
    let pin_glyph = t.pinned.then(|| s.pin_icon()).flatten();
    let mut badge_end = 44.0_f32;
    if status.is_some() {
        badge_end += 20.0;
    }
    let draft_end = badge_end;
    if show_draft {
        badge_end += 22.0;
    }
    let pin_end = badge_end;
    if pin_glyph.is_some() {
        badge_end += 20.0;
    }
    let title_mr = 32.0 + (badge_end - 44.0);
    let (select, close, middle, menu_uid) = (uid.clone(), uid.clone(), uid.clone(), uid.clone());
    let mut r = row()
        .key(format!("narrow-tab-{uid}"))
        .role("button")
        .label(title.clone())
        .w_full()
        .min_h(44.0)
        .h(44.0)
        .px(6.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        // A middle click closes it, as the titlebar's tabs do (`TabNavItem`'s `auxclick`).
        .closable_tab(move |s: &mut H, tx: &mut Tx| close_tab(s, &middle, tx))
        .on_press(move |s: &mut H, tx: &mut Tx| pick_tab(s, &select, tx))
        .children(active.then(|| wash(p.pressed, 6.0)))
        .child(row().size(16.0, 16.0).center().child(lead))
        .child(
            text(title)
                .key("title")
                .font(TITLE)
                .color(p.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .mr(title_mr),
        )
        .children(pin_glyph.map(|pin| {
            row()
                .key("pin-badge")
                .size(16.0, 16.0)
                .center()
                .pin(None, Some(14.0), Some(pin_end), None)
                .child(
                    icon(pin, 12.0)
                        .key("pinned-icon")
                        .color(p.icon_faint)
                        .help(t!("sidebar.recent.pinned")),
                )
                .a11y_hidden()
        }))
        .children(show_draft.then(|| {
            row()
                .key("draft-badge")
                .size(16.0, 16.0)
                .center()
                .pin(None, Some(14.0), Some(draft_end), None)
                .child(icon(&DRAFT_PENCIL, 12.0).key("unsent-draft").color(p.icon_faint).help(t!("rune.sidebar.unsentDraft")))
        }))
        .children(status.map(|st| status_mark(p, st).pin(None, Some(12.0), Some(44.0), None)))
        .child(
            row()
                .key("close")
                .role("button")
                .label_static(t!("common.close"))
                .size(44.0, 44.0)
                .radius(4.0)
                .focus_inset(p)
                .center()
                .pin(None, Some(0.0), Some(0.0), None)
                .on_press(move |s: &mut H, tx: &mut Tx| close_tab(s, &close, tx))
                .child(icon(&ic::XMARK_SMALL, 16.0).color(p.icon_faint)),
        );
    match (t.pinned, show_draft) {
        (true, true) => {
            r = r.description(format!(
                "{}, {}",
                t!("sidebar.recent.pinned"),
                t!("rune.sidebar.unsentDraft")
            ));
        }
        (true, false) => r = r.description_static(t!("sidebar.recent.pinned")),
        (false, true) => r = r.description_static(t!("rune.sidebar.unsentDraft")),
        (false, false) => {}
    }
    if active {
        r = r.fill(p.bg_deep);
    }
    r.on_secondary_press(move |s: &mut H, press: PointerPress, tx: &mut Tx| open_tab_menu(s, &menu_uid, press, tx))
}

/// `background: linear-gradient(over, over), base`'s overlay: the first child of an element
/// filled with `base`, under its content.
pub fn wash(over: rune::Color, radius: f32) -> El {
    el().key("wash").pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).radius(radius).fill(over)
}

/// The tab's mark in its 20 pt slot, 12 down, before the close button.
fn status_mark(p: &Pal, st: NarrowTabStatus) -> El {
    let dot = |c| el().size(7.0, 7.0).radius(3.5).fill(c);
    let mark = match st {
        NarrowTabStatus::Busy => tab_busy_glyph(&kit(p), 14.0),
        NarrowTabStatus::Attention => dot(p.warning),
        NarrowTabStatus::Unread => dot(p.bg_accent),
        NarrowTabStatus::Failed => dot(p.danger),
    };
    row().key("status").size(20.0, 20.0).center().child(mark)
}
