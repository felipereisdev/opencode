//! Optional task kind (`feature` / `improvement` / `bug`): icons, semantic colours, card badge,
//! new-task toggle chips, and detail-page picker.

use opencode_i18n::t;
use opencode_kit::model::TaskKind;
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::Pal;
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use rune::{Align, Color, Cursor, El, Icon, TextStyle, Tx, icon, row, text};
use rune_kit::StateColors;
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

const BADGE: TextStyle = TextStyle::new(11.0, 560.0).lh(14.0);
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

/// 4-point sparkle glyph for a new feature.
static FEATURE: Icon = Icon {
    name: "board-kind-feature",
    view: 16.0,
    body: r#"<path d="M8 1.75 9.65 6.35 14.25 8 9.65 9.65 8 14.25 6.35 9.65 1.75 8 6.35 6.35Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#,
};

/// Double upward chevron glyph for an improvement.
static IMPROVEMENT: Icon = Icon {
    name: "board-kind-improvement",
    view: 16.0,
    body: r#"<path d="M4 7.75 8 3.75l4 4M4 12.25 8 8.25l4 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Beetle glyph for a bug fix.
static BUG: Icon = Icon {
    name: "board-kind-bug",
    view: 16.0,
    body: r#"<rect x="5" y="5.5" width="6" height="8" rx="3" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M6.25 5.6 5 3.25M9.75 5.6 11 3.25M5.2 8.5h5.6M5 7.5 2.75 6.75M11 7.5l2.25-.75M5 10H2.5M11 10h2.5M5.25 12.25 3 13.25M10.75 12.25 13 13.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub fn label(kind: TaskKind) -> &'static str {
    match kind {
        TaskKind::Feature => t!("board.kind.feature"),
        TaskKind::Improvement => t!("board.kind.improvement"),
        TaskKind::Bug => t!("board.kind.bug"),
    }
}

pub fn glyph(kind: TaskKind) -> &'static Icon {
    match kind {
        TaskKind::Feature => &FEATURE,
        TaskKind::Improvement => &IMPROVEMENT,
        TaskKind::Bug => &BUG,
    }
}

pub fn colors(p: &Pal, kind: TaskKind) -> StateColors {
    match kind {
        TaskKind::Feature => p.v2.info,
        TaskKind::Improvement => p.v2.success,
        TaskKind::Bug => p.v2.danger,
    }
}

/// Compact pill showing the task's kind with glyph and label so it never depends on colour alone.
pub fn badge(p: &Pal, kind: TaskKind) -> El {
    let c = colors(p, kind);
    row()
        .h(20.0)
        .px(6.0)
        .gap(4.0)
        .radius(5.0)
        .center_y()
        .shrink()
        .fill(c.bg)
        .border(0.5, c.border)
        .child(icon(glyph(kind), 11.0).color(c.icon))
        .child(text(label(kind)).font(BADGE).color(c.fg))
}

/// Toggleable kind chips for the new-task dialog; clicking the selected kind clears it back to `None`.
pub fn chips(
    s: &App,
    p: &Pal,
    key: &str,
    current: Option<TaskKind>,
    pick: impl Fn(&mut App, Option<TaskKind>, &mut Tx) + Clone + 'static,
) -> El {
    let narrow = compact::on(s);
    row().key(key.to_owned()).w_full().gap(8.0).flex_wrap().children(TaskKind::ALL.into_iter().map(|kind| {
        let active = current == Some(kind);
        let next = (!active).then_some(kind);
        let c = colors(p, kind);
        let pick = pick.clone();
        row()
            .key(format!("{key}-{}", kind.key()))
            .role("button")
            .label(label(kind))
            .checked(active)
            .h(if narrow { compact::TOUCH } else { 30.0 })
            .px(if narrow { 12.0 } else { 10.0 })
            .gap(6.0)
            .center_y()
            .radius(6.0)
            .focus_default(p)
            .fill(if active { c.bg } else { Color::TRANSPARENT })
            .border(if active { 1.0 } else { 0.5 }, if active { c.border } else { p.border })
            .hover(if active { c.bg } else { p.layer2 })
            .press(p.pressed)
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                tx.instant();
                pick(s, next, tx);
            })
            .child(icon(glyph(kind), 12.0).color(if active { c.icon } else { p.icon_muted }))
            .child(text(label(kind)).font(CTRL).color(if active { c.fg } else { p.text }))
    }))
}

/// Popup menu trigger showing the task's kind (or a quiet placeholder when unset) for the detail page.
pub fn picker(
    s: &App,
    p: &Pal,
    key: &str,
    current: Option<TaskKind>,
    align: Align,
    pick: impl Fn(&mut App, Option<TaskKind>, &mut Tx) + Clone + 'static,
) -> El {
    let anchor = key.to_owned();
    let open = s.popup().open_at(&anchor);
    let narrow = compact::on(s);
    let current_label = current.map_or_else(|| t!("board.kind.none"), label);
    let anchor_open = anchor.clone();
    let button = row()
        .key(anchor.clone())
        .role("button")
        .label(format!("{}: {current_label}", t!("board.form.kind")))
        .expanded(open)
        .h(if narrow { compact::TOUCH } else { 28.0 })
        .px(8.0)
        .gap(6.0)
        .center_y()
        .shrink()
        .radius(6.0)
        .focus_default(p)
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
            let mut menu = Menu::new(t!("board.form.kind"))
                .align(align)
                .gap(4.0)
                .item(Item::new("", t!("board.kind.none")).checked(current.is_none()))
                .separator();
            for k in TaskKind::ALL {
                menu = menu.item(Item::new(k.key(), label(k)).icon(glyph(k)).checked(current == Some(k)));
            }
            let pick = pick.clone();
            popup::open(s, menu, anchor_open.clone(), tx, move |s: &mut App, picked, tx| {
                if let Some(value) = picked {
                    let next = TaskKind::parse(value);
                    if next != current {
                        tx.instant();
                        pick(s, next, tx);
                    }
                }
            });
        });
    match current {
        Some(kind) => {
            let c = colors(p, kind);
            button
                .fill(if open { p.pressed } else { c.bg })
                .hover(if open { p.pressed } else { p.layer2 })
                .border(0.5, c.border)
                .child(icon(glyph(kind), 12.0).color(c.icon))
                .child(text(label(kind)).font(CTRL).color(c.fg))
                .child(icon(&ic::CHEVRON_DOWN, 14.0).color(c.icon))
        }
        None => button
            .fill(if open { p.pressed } else { Color::TRANSPARENT })
            .hover(if open { p.pressed } else { p.layer2 })
            .border(0.5, p.border)
            .child(text(t!("board.form.kind")).font(CTRL).color(p.faint))
            .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted)),
    }
}
