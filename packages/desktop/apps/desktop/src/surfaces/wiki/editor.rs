//! The page editor, for a new page or an edit: title, slug (new pages only), summary with its
//! 240-character counter, and the Markdown content with Write and Preview.

use opencode_i18n::t;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextStyle, col, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, SegmentedControl, TextArea, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::view::Size;
use super::{Mode, SUMMARY_MAX, State, WIKI_STATE};

const HEADING: TextStyle = TextStyle::new(15.0, 560.0).lh(20.0).tracking(-0.06);
const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const HINT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0);
const COUNT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).features("'tnum' 1");

fn label(p: &Pal, words: &str) -> El {
    text(words.to_owned()).font(LABEL).color(p.text)
}

fn group(key: &'static str, children: Vec<El>) -> El {
    col().key(key).w_full().min_w(0.0).gap(8.0).children(children)
}

/// The editor for the open mode, `width` wide (the preview's Markdown fits it).
pub(super) fn view(s: &App, p: &Pal, width: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let top = row()
        .key("wiki-form-top")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text(heading(st.mode)).role("heading").level(2).font(HEADING).color(p.text).truncate().shrink().min_w(0.0))
        .child(spacer())
        .child(row().key("wiki-form-actions").gap(8.0).center_y().children(actions(p, st, Size::Small)));
    col()
        .key("wiki-form")
        .w_full()
        .min_w(0.0)
        .gap(18.0)
        .child(top)
        // The server's refusal shows by the actions, where Save was pressed.
        .children(st.form.error.as_ref().map(|error| conflict(p, error, st.mode == Mode::Edit)))
        .children(fields(s, p, width, Size::Small))
}

/// A phone's editor: its actions are in the page's foot, and [`refusal`] shows right above them.
pub(super) fn phone_body(s: &App, p: &Pal, width: f32) -> El {
    col().key("wiki-form").w_full().min_w(0.0).gap(18.0).children(fields(s, p, width, Size::Touch))
}

pub(super) fn heading(mode: Mode) -> &'static str {
    if mode == Mode::New { t!("wiki.new") } else { t!("wiki.form.editTitle") }
}

fn fields(s: &App, p: &Pal, width: f32, size: Size) -> Vec<El> {
    let k = &kit(p);
    let st = s.kernel.slots.get(&WIKI_STATE);
    let form = &st.form;
    let title = TextInput::new(&form.title)
        .width(None)
        .placeholder(t!("wiki.form.titlePlaceholder"))
        .label(t!("wiki.form.title"))
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.title);
    let title = size.field(title).build(k).key("wiki-form-title");
    let used = form.summary.text.trim().chars().count();
    let summary = match size {
        Size::Small => TextInput::new(&form.summary)
            .width(None)
            .placeholder(t!("wiki.form.summaryHint"))
            .label(t!("wiki.form.summary"))
            .invalid(used > SUMMARY_MAX)
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.summary)
            .build(k),
        // A phone's line holds a sixth of the longest summary.
        Size::Touch => TextArea::new(&form.summary)
            .width(None)
            .auto_grow(2, 8)
            .placeholder(t!("wiki.form.summaryHint"))
            .label(t!("wiki.form.summary"))
            .invalid(used > SUMMARY_MAX)
            .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.summary)
            .build(k),
    }
    .key("wiki-form-summary");
    let counter = text(format!("{used}/{SUMMARY_MAX}"))
        .key("wiki-form-summary-count")
        .font(COUNT)
        .color(if used > SUMMARY_MAX { p.danger } else { p.faint });

    let mut out = vec![group("wiki-form-title-group", vec![label(p, t!("wiki.form.title")), title])];
    if st.mode == Mode::New {
        let slug = TextInput::new(&form.slug)
            .width(None)
            .placeholder(t!("wiki.form.slugPlaceholder"))
            .label(t!("wiki.form.slug"))
            .spellcheck(false)
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.slug);
        let slug = size.field(slug).build(k).key("wiki-form-slug");
        let hint = text(t!("wiki.form.slugHint")).font(HINT).color(p.faint);
        out.push(group(
            "wiki-form-slug-group",
            match size {
                Size::Small => {
                    vec![row().w_full().gap(8.0).center_y().child(label(p, t!("wiki.form.slug"))).child(hint.truncate().shrink().min_w(0.0)), slug]
                }
                Size::Touch => vec![label(p, t!("wiki.form.slug")), slug, hint.w_full().wrap()],
            },
        ));
    }
    let summary_label = row().w_full().gap(8.0).center_y().child(label(p, t!("wiki.form.summary"))).child(spacer()).child(counter);
    out.push(group("wiki-form-summary-group", vec![summary_label, summary]));
    out.push(group("wiki-form-content-group", vec![content_bar(p, form.preview, size), content(s, p, width, size)]));
    out
}

fn content_bar(p: &Pal, preview: bool, size: Size) -> El {
    let modes = [t!("board.editor.write"), t!("board.editor.preview")];
    let tabs = SegmentedControl::new(&modes, Some(usize::from(preview)))
        .segment_key(0, "wiki-form-write")
        .segment_key(1, "wiki-form-preview")
        .label(t!("board.editor.mode"));
    let tabs = match size {
        Size::Small => tabs.fit(),
        Size::Touch => tabs.segment_size(88.0, compact::TOUCH),
    }
    .on_pick(|s: &mut App, i: usize, tx: &mut rune::Tx| super::set_preview(s, i == 1, tx))
    .build(&kit(p))
    .cursor(Cursor::Pointer)
    .key("wiki-form-mode");
    row().w_full().gap(8.0).center_y().child(label(p, t!("wiki.form.content"))).child(spacer()).child(tabs)
}

fn content(s: &App, p: &Pal, width: f32, size: Size) -> El {
    let form = &s.kernel.slots.get(&WIKI_STATE).form;
    if form.preview {
        let src = form.content.text.trim();
        let inner = if src.is_empty() {
            text(t!("board.editor.nothing")).font(HINT).color(p.muted)
        } else {
            crate::board::editor::markdown(s, p, src, width - 24.0)
        };
        return col()
            .key("wiki-form-preview-body")
            .w_full()
            .min_h(16.0 * 20.0 + 16.0)
            .padding(12.0)
            .radius(8.0)
            .border(0.5, p.border)
            .child(inner);
    }
    // A phone scrolls the form alone: a field scrolling inside it would catch the finger.
    let rows = if size == Size::Touch { 600 } else { 60 };
    TextArea::new(&form.content)
        .width(None)
        .auto_grow(16, rows)
        .return_inserts_newline(true)
        .placeholder(t!("wiki.form.contentPlaceholder"))
        .label(t!("wiki.form.content"))
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.content)
        .build(&kit(p))
        .key("wiki-form-content")
}

/// The server's refusal; after an edit, the page may have changed since it was opened.
fn conflict(p: &Pal, words: &str, reload: bool) -> El {
    let mut bar = row()
        .key("wiki-form-error")
        .w_full()
        .gap(8.0)
        .padding(10.0)
        .radius(8.0)
        .fill(p.layer1)
        .center_y()
        .child(icon(&ic::WARNING, 14.0).color(p.danger))
        .child(text(words.to_owned()).font(HINT).color(p.danger).wrap().grow(1.0).shrink().min_w(0.0));
    if reload {
        bar = bar.child(
            button(t!("wiki.conflict.reload"), ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .icon(&ic::REFRESH)
                .on_press(super::reload_conflict)
                .build(&kit(p))
                .key("wiki-form-reload")
                .help(t!("wiki.conflict.hint"))
                .cursor(Cursor::Pointer),
        );
    }
    bar
}

/// The same above a phone's foot, the button under the words and what it does spelled out. While
/// the keyboard is up only the words show, so that the fields keep some room; a phone on its side
/// (`flat`) has the button beside them.
pub(super) fn refusal(p: &Pal, words: &str, reload: bool, flat: bool) -> El {
    let line = row()
        .w_full()
        .gap(8.0)
        .child(row().h(HINT.line_height).center_y().child(icon(&ic::WARNING, 14.0).color(p.danger)))
        .child(text(words.to_owned()).font(HINT).color(p.danger).wrap().grow(1.0).shrink().min_w(0.0));
    let out = col().key("wiki-form-error").role("alert").w_full().px(compact::GUTTER).py(if flat { 4.0 } else { 12.0 }).gap(8.0).fill(p.layer1);
    let typing = opencode_ui::style::keyboard_inset() > 0.0 || opencode_ui::style::keyboard_resizes_viewport();
    if !reload || typing {
        return out.child(line.min_h(if flat { compact::TOUCH } else { 0.0 }).center_y());
    }
    let reload = button(t!("wiki.conflict.reload"), ButtonVariant::Neutral).icon(&ic::REFRESH).on_press(super::reload_conflict);
    let reload = Size::Touch.build(p, reload).key("wiki-form-reload").cursor(Cursor::Pointer);
    let hint = text(t!("wiki.conflict.hint")).font(HINT).color(p.muted).w_full().wrap();
    if flat {
        let said = col().grow(1.0).shrink().min_w(0.0).child(line).child(hint);
        return out.child(row().w_full().gap(12.0).center_y().child(said).child(reload));
    }
    out.child(line).child(hint).child(reload.w_full())
}

/// Cancel, and Save or Create.
pub(super) fn actions(p: &Pal, st: &State, size: Size) -> [El; 2] {
    let (can_save, saving) = (super::can_save(&st.form), st.form.saving);
    let cancel = button(t!("wiki.form.cancel"), ButtonVariant::Ghost).on_press(super::leave);
    let cancel = size.build(p, cancel).key("wiki-form-cancel").cursor(Cursor::Pointer);
    let words = if st.mode == Mode::New { t!("wiki.form.create") } else { t!("wiki.form.save") };
    let save = button(words, if saving { ButtonVariant::Loading } else { ButtonVariant::Contrast })
        .disabled(!can_save)
        .on_press(super::save);
    let save = size.build(p, save).key("wiki-form-save").cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed });
    [cancel, save]
}
