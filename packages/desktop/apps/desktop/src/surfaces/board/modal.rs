//! The new-task dialog: project, title, description or notes, the task's model, and whether an
//! agent writes the functional description before the task starts.

use opencode_i18n::t;
use opencode_ui::dialog::TITLE;
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::{DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal};
use rune::{Align, Color, Cursor, Cx, El, TextStyle, Tx, col, icon, row, spacer, text};
use rune_kit::{ButtonVariant, Checkbox, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::{BOARD_STATE, Draft};

const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const HINT: TextStyle = TextStyle::new(12.0, 440.0).lh(18.0);
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

pub fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Some(draft) = &st.draft else { return Vec::new() };
    let k = &kit(p);
    let heading = t!("board.form.newTitle");
    let narrow = compact::on(s);
    let win = dialog_window(cx, s.effective_zoom());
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
    // On a phone the notes grow with their text and the form scrolls: no scroller inside another.
    let (rows, width) = if narrow { ((10, 60), narrow_size(s).width(win[0]) - 2.0 * compact::GUTTER) } else { ((6, 16), 640.0) };
    let notes = super::editor::view(
        s,
        p,
        super::editor::Field::New,
        super::editor::Spec { label: t!("board.form.notes"), placeholder: t!("board.form.description"), rows, width },
    );
    let kind = super::kind::chips(s, p, "board-new-kind", draft.kind, super::set_draft_kind);
    let model = super::models::picker(s, p, "board-new-model", draft.model.as_ref(), t!("board.model.default"), |s, model, tx| {
        super::set_draft_model(s, model, tx)
    });
    let describe = Checkbox::new(draft.describe)
        .label(t!("board.form.describe"))
        .description(t!("board.form.describeHint"))
        .wrap()
        .on_toggle_tx(super::toggle_describe);
    // On a phone the box sits on the label's first line, not halfway down the hint.
    let describe = if narrow { describe.line_height(16.0).text_gap(4.0) } else { describe }
        .build(k)
        .key("board-new-describe")
        .cursor(Cursor::Pointer);
    let can_create = !st.title.text.trim().is_empty() && super::editor::ui(st, super::editor::Field::New).uploading == 0;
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
    if narrow {
        let fields = NarrowFields { title, kind, notes, describe, model, cancel, create };
        return narrow_view(s, p, draft, win, fields);
    }

    let fields = col()
        .key("board-new-form")
        .w_full()
        .min_w(0.0)
        .padding(16.0)
        .gap(18.0)
        .child(group("board-new-project-group", vec![label(p, t!("board.form.project")), project(s, p, draft)]))
        .child(group("board-new-title-group", vec![label(p, t!("board.form.title")), title]))
        .child(group("board-new-kind-group", vec![label(p, t!("board.form.kind")), kind]))
        .child(group("board-new-notes-group", vec![label(p, t!("board.form.notes")), notes]))
        .child(group("board-new-model-group", vec![label(p, t!("board.form.model")), row().child(model)]))
        .child(describe);
    let viewport = col().w_full().shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    let scroll = session_view::scroller::scroller("board-new-scroll").build::<App>(p, viewport, fields);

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
    sized_modal("board-new-dialog", p, DialogSize::Large, Fit::Content, win, card)
}

/// The form's controls, laid out by [`narrow_view`].
struct NarrowFields {
    title: El,
    kind: El,
    notes: El,
    describe: El,
    model: El,
    cancel: El,
    create: El,
}

/// A phone gives the dialog its whole window; a screen as large as an opened foldable keeps the
/// board in sight around it.
fn narrow_size(s: &App) -> DialogSize {
    match compact::shape(s) {
        compact::Shape::Tall | compact::Shape::Flat => DialogSize::Fullscreen,
        compact::Shape::Open => DialogSize::Large,
    }
}

/// The dialog on a phone: the whole window, for a quick capture. The project sits in the bar, seen
/// and changed without scrolling; the title and the notes come first, named by their placeholders;
/// what has a good default follows; Create stays at the foot, over the keyboard.
fn narrow_view(s: &App, p: &Pal, draft: &Draft, win: [f32; 2], fields: NarrowFields) -> Vec<El> {
    let heading = t!("board.form.newTitle");
    let size = narrow_size(s);
    let project = project_menu(s, p, draft).h(compact::TOUCH).max_w(size.width(win[0]) * 0.55).mr(compact::GUTTER - 4.0);
    let form = col()
        .key("board-new-form")
        .w_full()
        .min_w(0.0)
        .padding(compact::GUTTER)
        .gap(12.0)
        .child(fields.title.h(compact::TOUCH))
        .children(repositories(p, draft))
        .child(fields.kind)
        .child(fields.notes)
        .child(fields.describe.min_h(compact::TOUCH).items_start())
        .child(
            row()
                .key("board-new-model-group")
                .w_full()
                .gap(16.0)
                .center_y()
                .child(label(p, t!("board.form.model")))
                .child(spacer())
                .child(fields.model.h(compact::TOUCH)),
        );
    let viewport =
        col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0)).scroll_margin(super::editor::NARROW_SCROLL_MARGIN);
    // The foot has its own fill, so it takes the card's corners.
    let (cancel, create) = (fields.cancel.h(compact::TOUCH), fields.create.h(compact::TOUCH));
    let mut bar = vec![compact::title(p, "board-new-heading", heading, true), project];
    // On its side a phone has no height for a foot.
    let foot = if compact::shape(s) == compact::Shape::Flat {
        bar.push(row().pr(8.0).gap(8.0).center_y().child(cancel).child(create));
        None
    } else {
        Some(compact::foot("board-new-footer", p, vec![cancel, create.grow(1.0)]).corners([0.0, 0.0, 12.0, 12.0]))
    };
    let card = dialog_card(p, DialogKind::List)
        .key("board-new-card")
        .role("dialog")
        .label_static(heading)
        .clip_soft(0.0)
        // A stray tap beside the dialog must not throw the draft away; Cancel closes it.
        .modal_tx(false, super::close_new)
        .child(compact::bar("board-new-header", p, bar))
        .child(session_view::scroller::scroller("board-new-scroll").bar(session_view::scroller::Bar::ScrollView).build::<App>(p, viewport, form))
        .children(foot);
    sized_modal("board-new-dialog", p, size, Fit::Fixed, win, card)
}

fn group(key: &'static str, children: Vec<El>) -> El {
    col().key(key).w_full().min_w(0.0).gap(8.0).children(children)
}

fn label(p: &Pal, words: &str) -> El {
    text(words.to_owned()).font(LABEL).color(p.text)
}

/// The repositories the agents get with the task, when the project has several.
fn repositories(p: &Pal, draft: &Draft) -> Option<El> {
    let names: Vec<&str> = draft.project.repositories.iter().map(|repository| repository.name.as_str()).collect();
    (names.len() > 1).then(|| text(t!("board.form.repositories", names = names.join(", "))).font(HINT).color(p.muted).w_full().wrap())
}

/// The project the task goes to, over what the agents get with it: its folder, or its repositories.
fn project(s: &App, p: &Pal, draft: &Draft) -> El {
    let under = repositories(p, draft).unwrap_or_else(|| text(draft.project.directory().to_owned()).font(HINT).color(p.faint).truncate());
    col().w_full().min_w(0.0).gap(4.0).child(row().child(project_menu(s, p, draft))).child(under)
}

/// The project the task goes to, as a menu of the registered ones.
fn project_menu(s: &App, p: &Pal, draft: &Draft) -> El {
    let anchor = "board-new-project";
    let open = s.popup().open_at(anchor);
    let name = draft.project.name.clone();
    row()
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
            let current = s.kernel.slots.get(&BOARD_STATE).draft.as_ref().map(|d| d.project.key().to_owned()).unwrap_or_default();
            let menu = crate::surfaces::projects::choices(s).into_iter().fold(Menu::new(t!("board.form.project")).align(Align::Start).gap(4.0), |menu, project| {
                menu.item(Item::new(project.key().to_owned(), project.name.clone()).checked(project.key() == current))
            });
            popup::open(s, menu, anchor, tx, |s: &mut App, picked, tx| {
                if let Some(key) = picked {
                    super::pick_project(s, key, tx);
                }
            });
        })
        .child(text(name).font(CTRL).color(p.text).truncate())
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}
