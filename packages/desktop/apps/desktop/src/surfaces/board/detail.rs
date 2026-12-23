//! A task's page: its header and stage trail, then Description (Markdown), Comments and
//! Attachments as tabs.

use opencode_i18n::t;
use opencode_kit::model::{TaskAttachment, TaskAuthor, TaskComment, TaskDescribe, TaskInfo, TaskStatus};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Loader, SegmentedControl, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;

use super::editor::Field;
use super::{BOARD_STATE, Detail, Tab};

const TITLE: TextStyle = TextStyle::new(15.0, 560.0).lh(20.0).tracking(-0.06);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const AUTHOR: TextStyle = TextStyle::new(12.0, 560.0).lh(16.0);

fn rule(p: &Pal) -> El {
    el().w_full().h(0.5).fill(p.border).a11y_hidden()
}

pub fn page(s: &App, p: &Pal, width: f32) -> El {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Some(detail) = &st.detail else { return col() };
    let Some(task) = st.tasks.iter().find(|t| t.id == detail.id) else {
        return col()
            .key("board-detail")
            .w_full()
            .h_full()
            .child(header(s, p, None, false))
            .child(rule(p))
            .child(col().w_full().padding(24.0).child(text(t!("board.detail.notFound")).font(BODY).color(p.muted)));
    };
    let busy = st.busy.iter().any(|b| b == &task.id);
    // The content spans the whole page, less its padding.
    let inner = (width - 48.0).max(320.0);
    let content = match detail.tab {
        Tab::Description => description(s, p, task, detail, busy, inner),
        Tab::Plan => super::plan::view(s, p, task, inner),
        Tab::Comments => comments(s, p, detail, inner),
        Tab::Attachments => attachments(p, detail),
    };
    let body = col().key("board-detail-body-col").w_full().px(24.0).py(20.0).gap(16.0).child(content);
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0);
    let scroll = session_view::scroller::scroller("board-detail-scroll").build::<App>(p, viewport, col().w_full().child(body));
    col()
        .key("board-detail")
        .w_full()
        .h_full()
        .min_h(0.0)
        .child(header(s, p, Some(task), busy))
        .child(rule(p))
        .child(summary(s, p, task, detail))
        .child(rule(p))
        .child(scroll)
}

fn header(s: &App, p: &Pal, task: Option<&TaskInfo>, busy: bool) -> El {
    let k = &kit(p);
    let back = button(t!("board.back"), ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .icon(&ic::ARROW_LEFT)
        .on_press(super::close_task)
        .build(k)
        .key("board-detail-back")
        .cursor(Cursor::Pointer)
        .no_window_drag();
    let mut bar = row()
        .key("board-detail-header")
        .w_full()
        .h(64.0)
        .pl(16.0)
        .pr(12.0)
        .gap(8.0)
        .center_y()
        .window_drag()
        .child(crate::view::sidebar::collapsed_slot(s))
        .child(back);
    let Some(task) = task else { return bar };
    bar = bar
        .child(text(task.title.clone()).key("board-detail-title").role("heading").level(1).font(TITLE).color(p.text).truncate().shrink().min_w(0.0))
        .child(spacer());
    if let Some(session) = task.session_id.clone() {
        bar = bar.child(
            button(t!("board.action.openSession"), ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .icon(&ic::SPEECH_BUBBLE)
                .on_press(move |s: &mut App, tx: &mut Tx| super::open_session(s, &session, tx))
                .build(k)
                .key("board-detail-session")
                .cursor(Cursor::Pointer)
                .no_window_drag(),
        );
    }
    if let Some(url) = task.pull_request.clone() {
        bar = bar.child(
            button(t!("board.action.openPr"), ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .icon(&ic::ARROW_UP_RIGHT)
                .on_press(move |_: &mut App, tx: &mut Tx| super::open_pr(&url, tx))
                .build(k)
                .key("board-detail-pr")
                .cursor(Cursor::Pointer)
                .no_window_drag(),
        );
    }
    if task.status == TaskStatus::Todo {
        bar = bar.child(super::card::start_control(s, p, task, busy, "board-detail-action".to_owned()).no_window_drag());
    } else if let Some((label, action, variant)) = super::card::primary(task) {
        let id = task.id.clone();
        let mut b = button(label, if busy { ButtonVariant::Loading } else { variant }).control_size(ControlSize::Small).disabled(busy);
        if !busy {
            b = b.on_press(move |s: &mut App, tx: &mut Tx| super::act(s, &id, action, tx));
        }
        bar = bar.child(b.build(k).key("board-detail-action").cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }).no_window_drag());
    }
    let deletable = !busy && !matches!(task.status, TaskStatus::Queued | TaskStatus::Running | TaskStatus::Publishing);
    if deletable {
        let id = task.id.clone();
        bar = bar.child(
            IconButton::new(&ic::OUTLINE_TRASH)
                .variant(IconButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .label(t!("board.action.delete"))
                .on_press(move |s: &mut App, tx: &mut Tx| super::delete(s, &id, tx))
                .build(k)
                .key("board-detail-delete")
                .help(t!("board.action.delete"))
                .cursor(Cursor::Pointer)
                .no_window_drag(),
        );
    }
    bar
}

/// The stage trail, where the task runs, its model, and the tabs.
fn summary(s: &App, p: &Pal, task: &TaskInfo, detail: &Detail) -> El {
    let project = s.projects.iter().find(|project| project.directory == task.directory).map_or_else(|| task.directory.clone(), |project| project.name.to_string());
    let id = task.id.clone();
    let model = super::models::picker(s, p, "board-detail-model", task.model.as_ref(), t!("board.model.default"), move |s, model, tx| {
        super::set_task_model(s, &id, model, tx)
    });
    let mut meta = row().w_full().gap(12.0).center_y().flex_wrap().child(text(project).font(META).color(p.muted));
    if let Some(branch) = &task.branch {
        meta = meta.child(text(branch.clone()).font(MONO).color(p.muted).truncate());
    }
    let tasks = &s.kernel.slots.get(&BOARD_STATE).tasks;
    let deps: Vec<&str> = task.depends_on.iter().filter_map(|id| tasks.iter().find(|t| t.id == *id)).map(|t| t.title.as_str()).collect();
    if !deps.is_empty() {
        meta = meta.child(text([t!("board.detail.dependsOn"), " ", &deps.join(", ")].concat()).font(META).color(p.muted).truncate());
    }
    meta = meta.child(spacer()).child(model);
    let labels = [
        t!("board.tab.description").to_owned(),
        t!("board.tab.plan").to_owned(),
        format!("{} {}", t!("board.tab.comments"), task.comments),
        format!("{} {}", t!("board.tab.attachments"), task.attachments),
    ];
    let label_refs: Vec<&str> = labels.iter().map(String::as_str).collect();
    let current = Tab::ALL.iter().position(|tab| *tab == detail.tab);
    let tabs = ["description", "plan", "comments", "attachments"]
        .iter()
        .enumerate()
        .fold(SegmentedControl::new(&label_refs, current), |control, (i, key)| control.segment_key(i, format!("board-tab-{key}")))
        .label(task.title.clone())
        .fit()
        .on_pick(|s: &mut App, i: usize, tx: &mut Tx| {
            if let Some(tab) = Tab::ALL.get(i) {
                super::set_tab(s, *tab, tx);
            }
        })
        .build(&kit(p))
        .key("board-detail-tabs")
        .cursor(Cursor::Pointer);
    let mut block = col().key("board-detail-summary").w_full().px(24.0).py(16.0).gap(14.0).child(super::card::trail(p, task, task.waiting_for(tasks))).child(meta);
    if let (TaskStatus::Failed, Some(error)) = (task.status, &task.error) {
        block = block.child(text(error.clone()).font(META).color(p.danger).w_full().wrap());
    }
    block.child(row().child(tabs))
}

fn notice(p: &Pal, glyph: &'static rune::Icon, words: String, danger: bool) -> El {
    row()
        .w_full()
        .gap(8.0)
        .padding(10.0)
        .radius(8.0)
        .fill(p.layer1)
        .center_y()
        .child(icon(glyph, 14.0).color(if danger { p.danger } else { p.accent }))
        .child(text(words).font(META).color(if danger { p.danger } else { p.muted }).wrap().shrink().min_w(0.0))
}


fn description(s: &App, p: &Pal, task: &TaskInfo, detail: &Detail, busy: bool, inner: f32) -> El {
    let k = &kit(p);
    let st = s.kernel.slots.get(&BOARD_STATE);
    if detail.editing {
        let title = TextInput::new(&st.edit_title)
            .width(None)
            .label(t!("board.form.title"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&BOARD_STATE).edit_title)
            .build(k)
            .key("board-detail-title-field");
        let body = super::editor::view(
            s,
            p,
            Field::Edit,
            super::editor::Spec { label: t!("board.tab.description"), placeholder: t!("board.form.description"), rows: (12, 40), width: inner },
        );
        let can_save = !st.edit_title.text.trim().is_empty() && super::editor::ui(st, Field::Edit).uploading == 0;
        let save = button(t!("board.detail.save"), ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .disabled(!can_save)
            .on_press(super::save_edit)
            .build(k)
            .key("board-detail-save")
            .cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed });
        let cancel = button(t!("board.detail.cancel"), ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(super::cancel_edit)
            .build(k)
            .key("board-detail-cancel")
            .cursor(Cursor::Pointer);
        return col().w_full().gap(12.0).child(title).child(body).child(row().w_full().gap(8.0).child(spacer()).child(cancel).child(save));
    }
    let describing = task.describe == Some(TaskDescribe::Running);
    let can_describe = !busy && !describing && !matches!(task.status, TaskStatus::Running | TaskStatus::Publishing);
    let id = task.id.clone();
    let mut generate = button(t!("board.detail.describe"), if describing { ButtonVariant::Loading } else { ButtonVariant::Neutral })
        .control_size(ControlSize::Small)
        .icon(&ic::BRAIN)
        .disabled(!can_describe);
    if can_describe {
        generate = generate.on_press(move |s: &mut App, tx: &mut Tx| super::describe(s, &id, tx));
    }
    let edit = button(t!("board.detail.edit"), ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .icon(&ic::EDIT)
        .disabled(describing)
        .on_press(super::start_edit)
        .build(k)
        .key("board-detail-edit")
        .cursor(if describing { Cursor::NotAllowed } else { Cursor::Pointer });
    let toolbar = row()
        .w_full()
        .gap(8.0)
        .child(spacer())
        .child(generate.build(k).key("board-detail-describe").cursor(if can_describe { Cursor::Pointer } else { Cursor::NotAllowed }))
        .child(edit);
    let mut out = col().w_full().gap(16.0).child(toolbar);
    match &task.describe {
        Some(TaskDescribe::Running) => out = out.child(notice(p, &ic::BRAIN, t!("board.detail.describing").to_owned(), false)),
        Some(TaskDescribe::Failed(error)) => {
            out = out.child(notice(p, &ic::BRAIN, t!("board.detail.describeFailed").replace("{{error}}", error), true));
        }
        None => {}
    }
    match task.description.as_deref().filter(|d| !d.trim().is_empty()) {
        Some(src) => out.child(super::editor::markdown(s, p, src, inner)),
        None => out.child(text(t!("board.detail.noDescription")).font(BODY).color(p.muted)),
    }
}

fn author(p: &Pal, who: TaskAuthor) -> El {
    let (words, glyph, ink) = match who {
        TaskAuthor::User => (t!("board.author.user"), &ic::COMMENT, p.text),
        TaskAuthor::Agent => (t!("board.author.agent"), &ic::BRAIN, p.accent),
        TaskAuthor::Jev => (t!("board.author.jev"), &ic::OUTLINE_BRAIN, p.warning),
    };
    row().gap(6.0).center_y().child(icon(glyph, 12.0).color(ink)).child(text(words).font(AUTHOR).color(p.text))
}

fn when(s: &App, ms: i64) -> String {
    crate::surfaces::automations::format::relative_time(ms, *s.now_ms)
}

fn comments(s: &App, p: &Pal, detail: &Detail, inner: f32) -> El {
    let k = &kit(p);
    let st = s.kernel.slots.get(&BOARD_STATE);
    let mut list = col().key("board-comments").w_full().gap(12.0);
    if !detail.loaded {
        list = list.child(Loader::new().build(k));
    } else if detail.comments.is_empty() {
        list = list.child(text(t!("board.comment.empty")).font(BODY).color(p.muted));
    }
    for comment in &detail.comments {
        list = list.child(comment_row(s, p, k, comment, inner));
    }
    let field = super::editor::view(
        s,
        p,
        Field::Comment,
        super::editor::Spec { label: t!("board.comment.placeholder"), placeholder: t!("board.comment.placeholder"), rows: (3, 12), width: inner },
    );
    let can_send = !st.comment.text.trim().is_empty() && super::editor::ui(st, Field::Comment).uploading == 0;
    let send = button(t!("board.comment.send"), ButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .disabled(!can_send)
        .on_press(super::send_comment)
        .build(k)
        .key("board-comment-send")
        .cursor(if can_send { Cursor::Pointer } else { Cursor::NotAllowed });
    col().w_full().gap(20.0).child(list).child(col().w_full().gap(8.0).child(field).child(row().w_full().child(spacer()).child(send)))
}

fn comment_row(s: &App, p: &Pal, k: &Kit, comment: &TaskComment, inner: f32) -> El {
    let id = comment.id.clone();
    let delete = IconButton::new(&ic::OUTLINE_TRASH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(t!("board.comment.delete"))
        .on_press(move |s: &mut App, tx: &mut Tx| super::delete_comment(s, &id, tx))
        .build(k)
        .key(format!("board-comment-delete-{}", comment.id))
        .help(t!("board.comment.delete"))
        .cursor(rune::Cursor::Pointer);
    col()
        .key(format!("board-comment-{}", comment.id))
        .w_full()
        .gap(6.0)
        .padding(12.0)
        .radius(10.0)
        .border(0.5, p.border)
        .child(row().w_full().gap(8.0).center_y().child(author(p, comment.author)).child(text(when(s, comment.created)).font(META).color(p.faint)).child(spacer()).child(delete))
        .child(super::editor::markdown(s, p, &comment.body, inner - 24.0))
}

fn size(bytes: u64) -> String {
    match bytes {
        b if b >= 1 << 20 => format!("{:.1} MB", b as f64 / f64::from(1 << 20)),
        b if b >= 1 << 10 => format!("{:.0} KB", b as f64 / 1024.0),
        b => format!("{b} B"),
    }
}

fn attachments(p: &Pal, detail: &Detail) -> El {
    let k = &kit(p);
    let uploading = detail.uploading > 0;
    let add = button(if uploading { t!("board.attachment.uploading") } else { t!("board.attachment.add") }, if uploading { ButtonVariant::Loading } else { ButtonVariant::Neutral })
        .control_size(ControlSize::Small)
        .icon(&ic::PLUS)
        .on_press(super::add_attachments)
        .build(k)
        .key("board-attachment-add")
        .cursor(Cursor::Pointer);
    let mut list = col().key("board-attachments").w_full().gap(8.0);
    if !detail.loaded {
        list = list.child(Loader::new().build(k));
    } else if detail.attachments.is_empty() {
        list = list.child(text(t!("board.attachment.empty")).font(BODY).color(p.muted).wrap());
    }
    for file in &detail.attachments {
        list = list.child(attachment_row(p, k, file));
    }
    col().w_full().gap(16.0).child(row().w_full().child(spacer()).child(add)).child(list)
}

fn attachment_row(p: &Pal, k: &Kit, file: &TaskAttachment) -> El {
    let glyph = if file.mime.starts_with("image/") { &ic::PHOTO } else { &ic::FILE_DOCUMENT };
    let (blob, name) = (file.blob_id.clone(), file.name.clone());
    let save = IconButton::new(&ic::DOWNLOAD)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(t!("board.attachment.open"))
        .on_press(move |s: &mut App, tx: &mut Tx| super::save_attachment(s, blob.clone(), name.clone(), tx))
        .build(k)
        .key(format!("board-attachment-save-{}", file.id))
        .help(t!("board.attachment.open"))
        .cursor(Cursor::Pointer);
    let id = file.id.clone();
    let delete = IconButton::new(&ic::OUTLINE_TRASH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(t!("board.attachment.delete"))
        .on_press(move |s: &mut App, tx: &mut Tx| super::delete_attachment(s, &id, tx))
        .build(k)
        .key(format!("board-attachment-delete-{}", file.id))
        .help(t!("board.attachment.delete"))
        .cursor(Cursor::Pointer);
    let who = match file.author {
        TaskAuthor::User => t!("board.author.user"),
        TaskAuthor::Agent => t!("board.author.agent"),
        TaskAuthor::Jev => t!("board.author.jev"),
    };
    row()
        .key(format!("board-attachment-{}", file.id))
        .w_full()
        .gap(10.0)
        .px(12.0)
        .py(8.0)
        .radius(8.0)
        .border(0.5, p.border)
        .center_y()
        .child(icon(glyph, 16.0).color(p.icon_muted))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(text(file.name.clone()).font(BODY).color(p.text).truncate())
                .child(text(format!("{} · {} · {who}", file.mime, size(file.size))).font(META).color(p.muted).truncate()),
        )
        .child(save)
        .child(delete)
}
