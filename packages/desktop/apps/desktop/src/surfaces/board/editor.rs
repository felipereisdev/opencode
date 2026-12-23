//! The board's Markdown editor: a formatting toolbar, Write and Preview, and files or images
//! attached from the picker, a paste or a drop. An attachment is uploaded as a blob and lands in
//! the text as `![name](attachments/<blob>/<name>)` (a link for other files); the page reads those
//! through `MEDIA_DIR`, and the task's agents get the same files as attachments.

use std::path::PathBuf;
use std::rc::Rc;

use opencode_i18n::t;
use opencode_ui::palette::{Pal, kit};
use rune::{Cursor, El, Icon, Shadow, TextEdit, TextStyle, Tx, col, icon, row, spacer, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Loader, SegmentedControl, TextArea};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::{BOARD_STATE, State};

/// The pseudo directory board Markdown reads its pictures from: `attachments/<blob>/<name>` in it
/// is the blob's content (see the markdown image fetch in `boot.rs`).
pub const MEDIA_DIR: &str = "opencode-board-attachments";
/// Where an attachment's reference points, before its blob id.
const PREFIX: &str = "attachments/";

const HINT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0);

/// The phone's Write and Preview segments: wide enough for either in any language.
const NARROW_MODE_W: f32 = 88.0;
/// The least width with room for the uploading words beside the phone's modes and Attach, and
/// for its eight tools side by side at 40 pt.
const NARROW_ROOMY_W: f32 = 320.0;
/// The `scroll_margin` a phone page gives the scroller an editor sits in, so the caret stays
/// clear of the tools stuck to the scroller's foot.
pub const NARROW_SCROLL_MARGIN: f32 = compact::TOUCH + 8.0;

static BOLD: Icon = Icon {
    name: "board-bold",
    view: 16.0,
    body: r#"<path d="M4.5 2.75h4.25a2.75 2.75 0 0 1 0 5.5H4.5zM4.5 8.25h5a2.5 2.5 0 0 1 0 5H4.5z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none"/>"#,
};
static ITALIC: Icon = Icon {
    name: "board-italic",
    view: 16.0,
    body: r#"<path d="M6.5 2.75h6M3.5 13.25h6M9.75 2.75l-3.5 10.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/>"#,
};
static HEADING: Icon = Icon {
    name: "board-heading",
    view: 16.0,
    body: r#"<path d="M3.5 2.75v10.5M12.5 2.75v10.5M3.5 8h9" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/>"#,
};
static CLIP: Icon = Icon {
    name: "board-clip",
    view: 16.0,
    body: r#"<path d="M13 7.5 8 12.5a3.25 3.25 0 0 1-4.6-4.6l5.3-5.3a2.17 2.17 0 0 1 3.07 3.07L6.5 10.9a1.08 1.08 0 0 1-1.53-1.53L9.75 4.6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Which text an editor edits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    /// The new-task dialog's description.
    New,
    /// The open task's description, while editing it.
    Edit,
    /// The open task's comment composer.
    Comment,
}

impl Field {
    const fn index(self) -> usize {
        match self {
            Self::New => 0,
            Self::Edit => 1,
            Self::Comment => 2,
        }
    }

    const fn key(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Edit => "edit",
            Self::Comment => "comment",
        }
    }

    /// The text field's key, to focus it.
    pub const fn field_key(self) -> &'static str {
        match self {
            Self::New => "board-new-notes",
            Self::Edit => "board-detail-body",
            Self::Comment => "board-comment-field",
        }
    }
}

/// An editor's mode and the uploads it waits for.
#[derive(Clone, Copy, Debug, Default)]
pub struct Ui {
    pub preview: bool,
    pub uploading: usize,
    pub drop_hover: bool,
}

pub fn text_of(st: &State, field: Field) -> &TextEdit {
    match field {
        Field::New => &st.description,
        Field::Edit => &st.edit_body,
        Field::Comment => &st.comment,
    }
}

pub fn text_mut(st: &mut State, field: Field) -> &mut TextEdit {
    match field {
        Field::New => &mut st.description,
        Field::Edit => &mut st.edit_body,
        Field::Comment => &mut st.comment,
    }
}

pub fn ui(st: &State, field: Field) -> Ui {
    st.editors[field.index()]
}

pub fn ui_mut(st: &mut State, field: Field) -> &mut Ui {
    &mut st.editors[field.index()]
}

/// Board Markdown with its attached pictures.
pub fn markdown(s: &App, p: &Pal, src: &str, width: f32) -> El {
    let media = session_view::images::markdown::MdMedia {
        directory: Some(Rc::from(MEDIA_DIR)),
        scope: Some(Rc::from("board")),
        ..session_view::images::md_media(s, "")
    };
    session_view::style::markdown_with_highlights::<App>(p, src, 0.0, false, p.text, width, Vec::new(), Vec::new(), Some(media), &[], None, None)
}

/// The blob and name an attachment reference points at, from its link target.
pub fn reference_target(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix(PREFIX)?;
    let (blob, name) = rest.split_once('/')?;
    if blob.is_empty() || name.is_empty() || blob.contains(['.', '\\']) {
        return None;
    }
    let name = percent_decode(name);
    Some((blob.to_owned(), name))
}

/// The blob id a picture's path (`attachments/<blob>/<name>`) reads.
pub fn blob_of_path(path: &str) -> Option<String> {
    reference_target(path).map(|(blob, _)| blob)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(hex) = s.get(i + 1..i + 3)
            && let Ok(b) = u8::from_str_radix(hex, 16)
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        match c {
            ' ' => out.push_str("%20"),
            '(' => out.push_str("%28"),
            ')' => out.push_str("%29"),
            '[' => out.push_str("%5B"),
            ']' => out.push_str("%5D"),
            '%' => out.push_str("%25"),
            '<' => out.push_str("%3C"),
            '>' => out.push_str("%3E"),
            c => out.push(c),
        }
    }
    out
}

/// The Markdown an attachment lands as: a picture for an image, a link otherwise.
pub fn reference(blob: &str, name: &str, mime: &str) -> String {
    let alt = name.replace(['[', ']'], "");
    let target = format!("{PREFIX}{blob}/{}", percent_encode(name));
    if mime.starts_with("image/") { format!("![{alt}]({target})") } else { format!("[{alt}]({target})") }
}

/// Puts an attachment's reference at the caret: a picture on a line of its own.
pub fn insert_reference(edit: &mut TextEdit, blob: &str, name: &str, mime: &str) {
    let md = reference(blob, name, mime);
    let (at, _) = edit.range();
    let block = if mime.starts_with("image/") {
        let lead = if at == 0 || edit.text[..at].ends_with('\n') { "" } else { "\n" };
        format!("{lead}{md}\n")
    } else {
        md
    };
    edit.insert(&block);
}

// Formatting ----------------------------------------------------------------------------------

fn refocus(st: &mut State, field: Field, tx: &mut Tx) {
    text_mut(st, field).focused = true;
    tx.focus(field.field_key(), false);
    tx.instant();
}

/// Wraps the selection (or `placeholder`) in `before` and `after`, leaving the inside selected.
fn wrap(s: &mut App, field: Field, before: &str, after: &str, placeholder: &str, tx: &mut Tx) {
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    let edit = text_mut(st, field);
    let (a, b) = edit.range();
    let inner = if a == b { placeholder.to_owned() } else { edit.text[a..b].to_owned() };
    edit.insert(&format!("{before}{inner}{after}"));
    let start = a + before.len();
    edit.set_selection(start, start + inner.len());
    refocus(st, field, tx);
}

/// Adds `prefix` to every selected line, or takes it off when they all have it.
fn prefix_lines(s: &mut App, field: Field, prefix: &str, tx: &mut Tx) {
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    let edit = text_mut(st, field);
    let (a, b) = edit.range();
    let start = edit.text[..a].rfind('\n').map_or(0, |i| i + 1);
    let end = edit.text[b..].find('\n').map_or(edit.text.len(), |i| b + i);
    let block = edit.text[start..end].to_owned();
    let all = block.split('\n').all(|line| line.starts_with(prefix));
    let next: Vec<String> = block
        .split('\n')
        .map(|line| if all { line.strip_prefix(prefix).unwrap_or(line).to_owned() } else { format!("{prefix}{line}") })
        .collect();
    let next = next.join("\n");
    edit.set_selection(start, end);
    edit.insert(&next);
    edit.set_selection(start + next.len(), start + next.len());
    refocus(st, field, tx);
}

pub fn set_preview(s: &mut App, field: Field, preview: bool, tx: &mut Tx) {
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    ui_mut(st, field).preview = preview;
    if !preview {
        refocus(st, field, tx);
    }
    tx.instant();
}

// Attachments ---------------------------------------------------------------------------------

pub fn pick_files(s: &mut App, field: Field, tx: &mut Tx) {
    let _ = s;
    let options = rune::FileDialogOptions { title: t!("board.editor.attach").into(), ..Default::default() };
    tx.pick_files(options, move |s: &mut App, result, tx: &mut Tx| {
        if let Ok(Some(handles)) = result {
            attach_handles(s, field, handles, tx);
        }
    });
}

pub fn attach_handles(s: &mut App, field: Field, handles: Vec<rune::FileHandle>, tx: &mut Tx) {
    for handle in handles {
        super::source::upload(s, field, super::source::Payload::File(handle), tx);
    }
}

fn attach_paths(s: &mut App, field: Field, paths: &[PathBuf], tx: &mut Tx) {
    attach_handles(s, field, paths.iter().cloned().map(rune::FileHandle::from_path).collect(), tx);
}

/// Files dropped on an editor: paths on the desktop, browser `File`s on the web (Rune hands a
/// web drop only to `on_drop_file_handles`).
#[cfg(not(target_arch = "wasm32"))]
fn on_drop(el: El, field: Field) -> El {
    el.on_drop_files(move |s: &mut App, paths: &[PathBuf], tx: &mut Tx| {
        ui_mut(s.kernel.slots.get_mut(&BOARD_STATE), field).drop_hover = false;
        attach_paths(s, field, paths, tx);
    })
}

#[cfg(target_arch = "wasm32")]
fn on_drop(el: El, field: Field) -> El {
    el.on_drop_file_handles(move |s: &mut App, handles: &[rune::FileHandle], tx: &mut Tx| {
        ui_mut(s.kernel.slots.get_mut(&BOARD_STATE), field).drop_hover = false;
        attach_handles(s, field, handles.to_vec(), tx);
    })
    .drop_feedback(|_: &App, _| rune::DropFeedback::copy())
}

fn paste(s: &mut App, field: Field, content: &rune::ClipboardContent, tx: &mut Tx) -> bool {
    if let Some(image) = content.image() {
        let name = format!("{}-{}.png", t!("board.editor.pastedName"), chrono_stamp(*s.now_ms));
        super::source::upload(s, field, super::source::Payload::Bytes { name, bytes: image.png().to_vec() }, tx);
        return true;
    }
    if !content.files().is_empty() {
        attach_paths(s, field, content.files(), tx);
        return true;
    }
    false
}

/// A short, sortable stamp for a pasted picture's name.
fn chrono_stamp(ms: i64) -> String {
    format!("{}", ms / 1000)
}

// View ----------------------------------------------------------------------------------------

/// What one editor shows besides its text.
pub struct Spec {
    pub label: &'static str,
    pub placeholder: &'static str,
    pub rows: (usize, usize),
    /// Width for the preview's Markdown.
    pub width: f32,
}

/// One of the toolbar's buttons.
struct Tool {
    name: &'static str,
    glyph: &'static Icon,
    words: &'static str,
    run: fn(&mut App, Field, &mut Tx),
}

impl Tool {
    fn key(&self, field: Field) -> String {
        format!("board-editor-{}-{}", field.key(), self.name)
    }
}

fn formatting() -> [Tool; 8] {
    [
        Tool { name: "heading", glyph: &HEADING, words: t!("board.editor.heading"), run: |s, f, tx| prefix_lines(s, f, "## ", tx) },
        Tool { name: "bold", glyph: &BOLD, words: t!("board.editor.bold"), run: |s, f, tx| wrap(s, f, "**", "**", t!("board.editor.sample"), tx) },
        Tool { name: "italic", glyph: &ITALIC, words: t!("board.editor.italic"), run: |s, f, tx| wrap(s, f, "_", "_", t!("board.editor.sample"), tx) },
        Tool { name: "code", glyph: &ic::CODE, words: t!("board.editor.code"), run: |s, f, tx| wrap(s, f, "`", "`", "code", tx) },
        Tool { name: "link", glyph: &ic::LINK, words: t!("board.editor.link"), run: |s, f, tx| wrap(s, f, "[", "](https://)", t!("board.editor.sample"), tx) },
        Tool { name: "quote", glyph: &ic::OUTLINE_QUOTE, words: t!("board.editor.quote"), run: |s, f, tx| prefix_lines(s, f, "> ", tx) },
        Tool { name: "list", glyph: &ic::BULLET_LIST, words: t!("board.editor.list"), run: |s, f, tx| prefix_lines(s, f, "- ", tx) },
        Tool { name: "checklist", glyph: &ic::CHECKLIST, words: t!("board.editor.checklist"), run: |s, f, tx| prefix_lines(s, f, "- [ ] ", tx) },
    ]
}

fn attach() -> Tool {
    Tool { name: "attach", glyph: &CLIP, words: t!("board.editor.attach"), run: pick_files }
}

fn tool(p: &Pal, field: Field, tool: Tool) -> El {
    let run = tool.run;
    IconButton::new(tool.glyph)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(tool.words)
        .on_press(move |s: &mut App, tx: &mut Tx| run(s, field, tx))
        .build(&kit(p))
        .key(tool.key(field))
        .help(tool.words)
        .cursor(Cursor::Pointer)
}

/// The Write and Preview switch: as wide as its words, or its segments at `size`.
fn modes(p: &Pal, field: Field, ui: Ui, size: Option<[f32; 2]>) -> El {
    let modes = [t!("board.editor.write"), t!("board.editor.preview")];
    let tabs = SegmentedControl::new(&modes, Some(usize::from(ui.preview)))
        .segment_key(0, format!("board-editor-{}-write", field.key()))
        .segment_key(1, format!("board-editor-{}-preview", field.key()))
        .label(t!("board.editor.mode"));
    match size {
        Some([w, h]) => tabs.segment_size(w, h),
        None => tabs.fit(),
    }
    .on_pick(move |s: &mut App, i: usize, tx: &mut Tx| set_preview(s, field, i == 1, tx))
    .build(&kit(p))
    .key(format!("board-editor-{}-mode", field.key()))
    .cursor(Cursor::Pointer)
}

fn uploading(ui: Ui) -> String {
    t!("board.editor.uploading").replace("{{count}}", &ui.uploading.to_string())
}

/// The phone's row over the text: Write and Preview, and Attach at its end. Uploads show in the
/// room between them, in words where there is enough, so neither moves.
fn narrow_bar(p: &Pal, field: Field, ui: Ui, width: f32) -> El {
    let mut bar = row().w_full().h(compact::TOUCH).center_y().child(modes(p, field, ui, Some([NARROW_MODE_W, compact::TOUCH]))).child(spacer());
    if ui.uploading > 0 {
        let words = (width >= NARROW_ROOMY_W).then(|| text(uploading(ui)).font(HINT).color(p.muted));
        bar = bar.child(row().key("uploading").label(uploading(ui)).gap(6.0).center_y().child(Loader::new().build(&kit(p))).children(words));
    }
    if ui.preview {
        return bar;
    }
    let tool = attach();
    bar.child(compact::icon_button(p, &tool.key(field), tool.glyph, tool.words, move |s, tx| pick_files(s, field, tx)))
}

/// The phone's formatting tools, in a strip under the text that stays over the keyboard (or the
/// page's foot) while a long text scrolls. Its presses keep the text focused, so the keyboard
/// stays up.
fn narrow_strip(p: &Pal, field: Field, width: f32) -> El {
    // Where eight don't fit, the last one showing is cut in half, which says the strip scrolls.
    let tool_w = if width >= NARROW_ROOMY_W { 40.0 } else { compact::TOUCH };
    let tools = formatting().into_iter().map(|tool| {
        let run = tool.run;
        compact::icon_button(p, &tool.key(field), tool.glyph, tool.words, move |s, tx| run(s, field, tx))
            .min_w(tool_w)
            .w(tool_w)
            .grow(1.0)
            .preserve_focus_on_press(true)
    });
    row()
        .key(format!("board-editor-{}-tools", field.key()))
        .role("toolbar")
        .label(t!("board.editor.formatting"))
        .w_full()
        .h(compact::TOUCH)
        .fill(p.bg_base)
        .preserve_focus_on_press(true)
        .scroll_x()
        .scroll_edge_fade(16.0)
        .children(tools)
}

fn toolbar(p: &Pal, field: Field, ui: Ui) -> El {
    let mut bar = row().w_full().gap(2.0).center_y().child(modes(p, field, ui, None)).child(spacer());
    if ui.uploading > 0 {
        bar = bar.child(
            row()
                .gap(6.0)
                .center_y()
                .px(6.0)
                .child(Loader::new().build(&kit(p)))
                .child(text(uploading(ui)).font(HINT).color(p.muted)),
        );
    }
    if !ui.preview {
        bar = bar.children(formatting().into_iter().chain([attach()]).map(|t| tool(p, field, t)));
    }
    bar
}

pub fn view(s: &App, p: &Pal, field: Field, spec: Spec) -> El {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let ui = ui(st, field);
    let edit = text_of(st, field);
    let narrow = compact::on(s);
    let width = if narrow { rune::memo::layout_size("zoom").map_or(spec.width, |[w, _]| spec.width.min(w - 2.0 * compact::GUTTER)) } else { spec.width };
    let body = if ui.preview {
        let src = edit.text.trim();
        let inner = if src.is_empty() {
            text(t!("board.editor.nothing")).font(HINT).color(p.muted)
        } else {
            markdown(s, p, src, width - 24.0)
        };
        col()
            .key(format!("board-editor-{}-preview-body", field.key()))
            .w_full()
            .min_h(spec.rows.0 as f32 * 20.0 + 16.0)
            .padding(12.0)
            .radius(8.0)
            .border(0.5, p.border)
            .child(inner)
    } else {
        TextArea::new(edit)
            .width(None)
            .auto_grow(spec.rows.0, spec.rows.1)
            .return_inserts_newline(true)
            .placeholder(spec.placeholder)
            .label(spec.label)
            .on_edit(move |s: &mut App| text_mut(s.kernel.slots.get_mut(&BOARD_STATE), field))
            .on_input_paste(move |s: &mut App, content: &rune::ClipboardContent, tx: &mut Tx| paste(s, field, content, tx))
            .build(&kit(p))
            .key(field.field_key())
    };
    let frame = col().key(format!("board-editor-{}", field.key())).w_full().min_w(0.0).gap(6.0).radius(10.0);
    let mut frame = if narrow {
        let tools = (!ui.preview)
            .then(|| narrow_strip(p, field, width).sticky_bottom(0.0).stuck_shadow(Shadow { y: -0.5, color: p.border, ..Shadow::default() }));
        // The strip sticks within the text's own column, so it never covers the modes.
        frame.child(narrow_bar(p, field, ui, width)).child(col().key("text").w_full().min_w(0.0).gap(6.0).child(body).children(tools))
    } else {
        let hint = (!ui.preview).then(|| {
            let hint = text(t!("board.editor.hint")).font(HINT).color(p.faint).wrap();
            row().w_full().gap(6.0).center_y().child(icon(&ic::PHOTO, 12.0).color(p.faint)).child(hint)
        });
        frame.child(toolbar(p, field, ui)).child(body).children(hint)
    };
    frame = on_drop(frame, field)
        .on_drop_hover(move |s: &mut App, over: bool, tx: &mut Tx| {
            ui_mut(s.kernel.slots.get_mut(&BOARD_STATE), field).drop_hover = over;
            tx.instant();
        });
    if ui.drop_hover {
        frame = frame.fill(p.layer1).border(1.0, p.accent);
    }
    frame
}
