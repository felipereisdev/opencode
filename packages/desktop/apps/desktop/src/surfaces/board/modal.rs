//! The new-task dialog: project, title, description or notes, the task's model, and whether an
//! agent writes the functional description before the task starts.

use opencode_i18n::t;
use opencode_ui::dialog::TITLE;
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::{DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal};
use rune::{Align, Color, Cursor, Cx, El, TextStyle, Tx, col, icon, row, spacer, text};
use rune_kit::{ButtonVariant, Checkbox, TextArea, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;

use super::{BOARD_STATE, Draft};

const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const HINT: TextStyle = TextStyle::new(12.0, 440.0).lh(18.0);
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

pub fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Some(draft) = &st.draft else { return Vec::new() };
    let k = &kit(p);
    let heading = t!("board.form.newTitle");
    let title = TextInput::new(&st.title)
        .large()
        .width(None)
        .placeholder(t!("board.form.title"))
        .label(t!("board.form.title"))
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&BOARD_STATE).title)
        .on_submit(super::submit_new)
        .build(k)
        .key("board-new-title");
    let notes = TextArea::new(&st.description)
        .width(None)
        .auto_grow(5, 14)
        .return_inserts_newline(true)
        .placeholder(t!("board.form.description"))
        .label(t!("board.form.notes"))
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&BOARD_STATE).description)
        .build(k)
        .key("board-new-notes");
    let model = super::models::picker(s, p, "board-new-model", draft.model.as_ref(), t!("board.model.default"), |s, model, tx| {
        super::set_draft_model(s, model, tx)
    });
    let describe = Checkbox::new(draft.describe)
        .label(t!("board.form.describe"))
        .description(t!("board.form.describeHint"))
        .wrap()
        .on_toggle_tx(super::toggle_describe)
        .build(k)
        .key("board-new-describe")
        .cursor(Cursor::Pointer);

    let fields = col()
        .key("board-new-form")
        .w_full()
        .min_w(0.0)
        .padding(16.0)
        .gap(18.0)
        .child(group("board-new-project-group", vec![label(p, t!("board.form.project")), project(s, p, draft)]))
        .child(group("board-new-title-group", vec![label(p, t!("board.form.title")), title]))
        .child(group("board-new-notes-group", vec![label(p, t!("board.form.notes")), notes]))
        .child(group("board-new-model-group", vec![label(p, t!("board.form.model")), row().child(model)]))
        .child(describe);
    let viewport = col().w_full().shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    let scroll = session_view::scroller::scroller("board-new-scroll").build::<App>(p, viewport, fields);

    let can_create = !st.title.text.trim().is_empty();
    let cancel = button(t!("board.form.cancel"), ButtonVariant::Ghost)
        .on_press(super::close_new)
        .build(k)
        .key("board-new-cancel")
        .cursor(Cursor::Pointer);
    let create = button(t!("board.form.create"), ButtonVariant::Contrast)
        .disabled(!can_create)
        .on_press(super::submit_new)
        .build(k)
        .key("board-new-create")
        .cursor(if can_create { Cursor::Pointer } else { Cursor::NotAllowed });
    let footer = row().key("board-new-footer").w_full().padding(16.0).gap(8.0).center_y().child(spacer()).child(cancel).child(create);

    let card = dialog_card(p, DialogKind::Form)
        .key("board-new-card")
        .role("dialog")
        .label_static(heading)
        .clip_soft(0.0)
        .modal_tx(true, super::close_new)
        .child(row().key("board-new-header").w_full().padding(16.0).child(text(heading).font(TITLE).color(p.text)))
        .child(rune::hairline(p.border).w_full())
        .child(scroll)
        .child(rune::hairline(p.border).w_full())
        .child(footer);
    sized_modal("board-new-dialog", p, DialogSize::Large, Fit::Content, dialog_window(cx, s.effective_zoom()), card)
}

fn group(key: &'static str, children: Vec<El>) -> El {
    col().key(key).w_full().min_w(0.0).gap(8.0).children(children)
}

fn label(p: &Pal, words: &str) -> El {
    text(words.to_owned()).font(LABEL).color(p.text)
}

/// The project the task goes to, as a menu of the open projects.
fn project(s: &App, p: &Pal, draft: &Draft) -> El {
    let anchor = "board-new-project";
    let open = s.popup().open_at(anchor);
    let current = s.projects.iter().find(|project| project.directory == draft.directory);
    let name = current.map_or_else(|| draft.directory.clone(), |project| project.name.to_string());
    let trigger = row()
        .key(anchor)
        .role("button")
        .label(format!("{}: {name}", t!("board.form.project")))
        .expanded(open)
        .h(32.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .border(0.5, p.border)
        .focus_default(p)
        .fill(if open { p.pressed } else { Color::TRANSPARENT })
        .hover(if open { p.pressed } else { p.layer2 })
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
            let current = s.kernel.slots.get(&BOARD_STATE).draft.as_ref().map(|d| d.directory.clone()).unwrap_or_default();
            let menu = s.projects.iter().fold(Menu::new(t!("board.form.project")).align(Align::Start).gap(4.0), |menu, project| {
                menu.item(Item::new(project.directory.clone(), project.name.to_string()).checked(project.directory == current))
            });
            popup::open(s, menu, anchor, tx, |s: &mut App, picked, tx| {
                if let Some(directory) = picked {
                    super::pick_project(s, directory.to_owned(), tx);
                }
            });
        })
        .child(text(name).font(CTRL).color(p.text).truncate())
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted));
    col()
        .gap(4.0)
        .child(row().child(trigger))
        .child(text(draft.directory.clone()).font(HINT).color(p.faint).truncate())
}
