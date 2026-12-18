//! The page editor, for a new page or an edit: title, slug (new pages only), summary with its
//! 240-character counter, and the Markdown content with Write and Preview.

use opencode_i18n::t;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextStyle, col, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, SegmentedControl, TextArea, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;

use super::{Mode, SUMMARY_MAX, WIKI_STATE};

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
    let k = &kit(p);
    let st = s.kernel.slots.get(&WIKI_STATE);
    let form = &st.form;
    let new = st.mode == Mode::New;
    let title = TextInput::new(&form.title)
        .width(None)
        .placeholder(t!("wiki.form.titlePlaceholder"))
        .label(t!("wiki.form.title"))
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.title)
        .build(k)
        .key("wiki-form-title");
    let summary = TextInput::new(&form.summary)
        .width(None)
        .placeholder(t!("wiki.form.summaryHint"))
        .label(t!("wiki.form.summary"))
        .invalid(form.summary.text.trim().chars().count() > SUMMARY_MAX)
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.summary)
        .build(k)
        .key("wiki-form-summary");
    let used = form.summary.text.trim().chars().count();
    let counter = text(format!("{used}/{SUMMARY_MAX}"))
        .key("wiki-form-summary-count")
        .font(COUNT)
        .color(if used > SUMMARY_MAX { p.danger } else { p.faint });

    let heading = if new { t!("wiki.new") } else { t!("wiki.form.editTitle") };
    let mut out = col()
        .key("wiki-form")
        .w_full()
        .min_w(0.0)
        .gap(18.0)
        .child(
            row()
                .key("wiki-form-top")
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(heading).role("heading").level(2).font(HEADING).color(p.text).truncate().shrink().min_w(0.0))
                .child(spacer())
                .child(actions(p, new, super::can_save(form), form.saving)),
        );
    // The server's refusal shows by the actions, where Save was pressed.
    if let Some(error) = &form.error {
        out = out.child(conflict(p, error, st.mode == Mode::Edit));
    }
    out = out
        .child(group("wiki-form-title-group", vec![label(p, t!("wiki.form.title")), title]));
    if new {
        let slug = TextInput::new(&form.slug)
            .width(None)
            .placeholder(t!("wiki.form.slugPlaceholder"))
            .label(t!("wiki.form.slug"))
            .spellcheck(false)
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).form.slug)
            .build(k)
            .key("wiki-form-slug");
        let slug_label = row().w_full().gap(8.0).center_y().child(label(p, t!("wiki.form.slug"))).child(text(t!("wiki.form.slugHint")).font(HINT).color(p.faint).truncate().shrink().min_w(0.0));
        out = out.child(group("wiki-form-slug-group", vec![slug_label, slug]));
    }
    let summary_label = row().w_full().gap(8.0).center_y().child(label(p, t!("wiki.form.summary"))).child(spacer()).child(counter);
    out = out
        .child(group("wiki-form-summary-group", vec![summary_label, summary]))
        .child(group("wiki-form-content-group", vec![content_bar(p, form.preview), content(s, p, width)]));
    out
}

fn content_bar(p: &Pal, preview: bool) -> El {
    let modes = [t!("board.editor.write"), t!("board.editor.preview")];
    let tabs = SegmentedControl::new(&modes, Some(usize::from(preview)))
        .segment_key(0, "wiki-form-write")
        .segment_key(1, "wiki-form-preview")
        .label(t!("board.editor.mode"))
        .fit()
        .on_pick(|s: &mut App, i: usize, tx: &mut rune::Tx| super::set_preview(s, i == 1, tx))
        .build(&kit(p))
        .key("wiki-form-mode")
        .cursor(Cursor::Pointer);
    row().w_full().gap(8.0).center_y().child(label(p, t!("wiki.form.content"))).child(spacer()).child(tabs)
}

fn content(s: &App, p: &Pal, width: f32) -> El {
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
    TextArea::new(&form.content)
        .width(None)
        .auto_grow(16, 60)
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

fn actions(p: &Pal, new: bool, can_save: bool, saving: bool) -> El {
    let k = &kit(p);
    let cancel = button(t!("wiki.form.cancel"), ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(super::cancel_edit)
        .build(k)
        .key("wiki-form-cancel")
        .cursor(Cursor::Pointer);
    let words = if new { t!("wiki.form.create") } else { t!("wiki.form.save") };
    let save = button(words, if saving { ButtonVariant::Loading } else { ButtonVariant::Contrast })
        .control_size(ControlSize::Small)
        .disabled(!can_save)
        .on_press(super::save)
        .build(k)
        .key("wiki-form-save")
        .cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed });
    row().key("wiki-form-actions").gap(8.0).center_y().child(cancel).child(save)
}
