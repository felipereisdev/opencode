//! A provider › model › effort menu over the server's model catalog, as Settings › Roles draws it,
//! for the board's settings, the new-task dialog and a task's page.

use opencode_kit::model::ModelRef;
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::Pal;
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use rune::{Align, Color, Cursor, El, TextStyle, Tx, icon, row, text};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    chars.next().map(|first| first.to_uppercase().collect::<String>() + chars.as_str()).unwrap_or_default()
}

fn value(m: &ModelRef) -> String {
    let base = format!("{}/{}", m.provider, m.id);
    if m.variant.is_empty() { base } else { format!("{base}#{}", m.variant) }
}

/// `provider/model#variant` back to a model; empty is "none".
fn parse(value: &str) -> Option<ModelRef> {
    let (base, variant) = value.split_once('#').unwrap_or((value, ""));
    let (provider, id) = base.split_once('/')?;
    Some(ModelRef { provider: provider.to_owned(), id: id.to_owned(), variant: variant.to_owned() })
}

fn menu(s: &App, key: &str, current: &str, none_label: &str) -> Menu {
    let mut menu = Menu::new(none_label.to_owned()).align(Align::End).gap(4.0).item(Item::new("", none_label.to_owned()).checked(current.is_empty()));
    // Three menus side by side don't fit a phone: there the providers head groups of one list.
    let narrow = compact::on(s);
    let models = &s.composer_ext.pickers.catalog.models;
    let mut providers: Vec<&str> = Vec::new();
    for m in models.iter() {
        if !providers.contains(&m.provider()) {
            providers.push(m.provider());
        }
    }
    for provider in providers {
        let items: Vec<_> = models.iter().filter(|m| m.provider() == provider).collect();
        let group = items.first().map_or_else(|| provider.to_owned(), |m| m.group.to_string());
        let list = |into: Menu| {
            items.iter().fold(into, |list, m| {
                let base = format!("{}/{}", m.provider(), m.id());
                if m.variants.is_empty() {
                    return list.item(Item::new(base.clone(), m.name.to_string()).checked(current == base));
                }
                let mut efforts = Menu::new(m.name.to_string())
                    .item(Item::new(base.clone(), opencode_i18n::t!("board.model.automatic")).checked(current == base));
                for v in &m.variants {
                    let full = format!("{base}#{v}");
                    efforts = efforts.item(Item::new(full.clone(), capitalize(v)).checked(current == full));
                }
                list.submenu(format!("{key}-model-{base}"), m.name.to_string(), efforts)
            })
        };
        menu = if narrow {
            list(menu.group(group))
        } else {
            menu.submenu(format!("{key}-provider-{provider}"), group.clone(), list(Menu::new(group)))
        };
    }
    menu
}

/// `model`'s name in the server's catalog, else `provider/id`.
pub fn label(s: &App, model: &ModelRef) -> String {
    s.composer_ext.pickers.catalog.models.iter().find(|m| m.provider() == model.provider && m.id() == model.id).map_or_else(
        || format!("{}/{}", model.provider, model.id),
        |m| m.name.to_string(),
    )
}

/// A trigger showing `current` (or `none_label`) that opens the menu; `pick` gets the choice.
pub fn picker(
    s: &App,
    p: &Pal,
    key: &str,
    current: Option<&ModelRef>,
    none_label: &str,
    pick: impl Fn(&mut App, Option<ModelRef>, &mut Tx) + Clone + 'static,
) -> El {
    picker_with(s, p, key, current, none_label, false, pick)
}

/// Like [`picker`], with `none_label` drawn faint when nothing is picked: the value is inherited.
pub fn inherit_picker(
    s: &App,
    p: &Pal,
    key: &str,
    current: Option<&ModelRef>,
    none_label: &str,
    pick: impl Fn(&mut App, Option<ModelRef>, &mut Tx) + Clone + 'static,
) -> El {
    picker_with(s, p, key, current, none_label, true, pick)
}

fn picker_with(
    s: &App,
    p: &Pal,
    key: &str,
    current: Option<&ModelRef>,
    none_label: &str,
    faint_none: bool,
    pick: impl Fn(&mut App, Option<ModelRef>, &mut Tx) + Clone + 'static,
) -> El {
    let selected = current.and_then(|r| s.composer_ext.pickers.catalog.models.iter().find(|m| m.provider() == r.provider && m.id() == r.id));
    let label = current.map_or_else(|| none_label.to_owned(), |r| self::label(s, r));
    let anchor = key.to_owned();
    let open = s.popup().open_at(&anchor);
    let mut words = row().center_y().gap(4.0).shrink().min_w(0.0);
    let narrow = compact::on(s);
    // A phone's width goes to the model's own name; the menu has it under its provider.
    if let Some(m) = selected.filter(|_| !narrow) {
        words = words.child(text(m.group.to_string()).font(CTRL).color(p.faint).truncate()).child(text("/").font(CTRL).color(p.faint));
    }
    let ink = if current.is_none() && faint_none { p.faint } else { p.text };
    words = words.child(text(label.clone()).font(CTRL).color(ink).truncate());
    if let Some(variant) = current.map(|r| r.variant.as_str()).filter(|v| !v.is_empty()) {
        words = words.child(text(capitalize(variant)).font(CTRL).color(p.faint).ml(4.0));
    }
    let current_value = current.map(value).unwrap_or_default();
    let (menu_key, anchor_open, none_label) = (key.to_owned(), anchor.clone(), none_label.to_owned());
    row()
        .key(anchor.clone())
        .role("button")
        .label(format!("{}: {label}", opencode_i18n::t!("board.form.model")))
        .expanded(open)
        .h(if narrow { compact::TOUCH } else { 28.0 })
        .px(8.0)
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .max_w(360.0)
        .radius(6.0)
        .border(0.5, p.border)
        .focus_default(p)
        .fill(if open { p.pressed } else { Color::TRANSPARENT })
        .hover(if open { p.pressed } else { p.layer2 })
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
            let menu = menu(s, &menu_key, &current_value, &none_label);
            let pick = pick.clone();
            popup::open(s, menu, anchor_open.clone(), tx, move |s: &mut App, picked, tx| {
                if let Some(value) = picked {
                    tx.instant();
                    pick(s, parse(value), tx);
                }
            });
        })
        .child(words)
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}
