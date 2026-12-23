//! A task's page: its header and stage trail, then Description (Markdown), Plan, Comments and
//! Attachments as tabs. A narrow window scrolls the title and trail away with the text, holds
//! the tabs at the top and puts the one thing to do next in a foot.

use opencode_i18n::t;
use opencode_kit::model::{TaskAttachment, TaskAuthor, TaskComment, TaskDescribe, TaskInfo, TaskStatus};
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _};
use opencode_ui::widgets::button;
use rune::{Align, Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Loader, SegmentedControl, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact::{self, GUTTER, TOUCH};

use super::editor::Field;
use super::source::Fetch;
use super::{BOARD_STATE, Detail, Tab};

const TITLE: TextStyle = TextStyle::new(15.0, 560.0).lh(20.0).tracking(-0.06);
/// The title as a narrow page's own heading.
const HEADING: TextStyle = TextStyle::new(18.0, 600.0).lh(24.0).tracking(-0.2);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const AUTHOR: TextStyle = TextStyle::new(12.0, 560.0).lh(16.0);

fn rule(p: &Pal) -> El {
    el().w_full().h(0.5).fill(p.border).a11y_hidden()
}

/// `b` at the wide page's size, or tall enough for a finger.
fn sized(b: Button, k: &Kit, touch: bool) -> El {
    if touch { b.build(k).h(TOUCH) } else { b.control_size(ControlSize::Small).build(k) }
}

pub fn page(s: &App, p: &Pal, width: f32) -> El {
    if compact::on(s) {
        return narrow_page(s, p, width);
    }
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Some(detail) = &st.detail else { return col() };
    let Some(task) = st.tasks.iter().find(|t| t.id == detail.id) else {
        return col()
            .key("board-detail")
            .w_full()
            .h_full()
            .child(header(s, p, None, false))
            .child(rule(p))
            .child(col().w_full().padding(24.0).child(text(missing(st)).font(BODY).color(p.muted)));
    };
    let busy = st.busy.iter().any(|b| b == &task.id);
    // The content spans the whole page, less its padding.
    let inner = (width - 48.0).max(320.0);
    let content = tab_content(s, p, task, detail, busy, inner, false);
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

/// The picked tab's page. `touch` lays it out for a narrow window, where the foot holds the
/// buttons that finish an edit or send a comment.
fn tab_content(s: &App, p: &Pal, task: &TaskInfo, detail: &Detail, busy: bool, inner: f32, touch: bool) -> El {
    match detail.tab {
        Tab::Description => description(s, p, task, detail, busy, inner, touch),
        Tab::Plan => super::plan::view(s, p, task, inner, touch),
        Tab::Comments => comments(s, p, detail, inner, touch),
        Tab::Attachments => attachments(p, detail, touch),
    }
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
            button(super::card::open_pr_label(task), ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .icon(&ic::ARROW_UP_RIGHT)
                .on_press(move |_: &mut App, tx: &mut Tx| super::open_pr(&url, tx))
                .build(k)
                .key("board-detail-pr")
                .cursor(Cursor::Pointer)
                .no_window_drag(),
        );
    }
    if let Some(action) = action(s, p, task, busy, false) {
        bar = bar.child(action.no_window_drag());
    }
    if deletable(task, busy) {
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

fn deletable(task: &TaskInfo, busy: bool) -> bool {
    !busy && !matches!(task.status, TaskStatus::Queued | TaskStatus::Running | TaskStatus::Publishing)
}

/// The action the task waits for, if any: Start with its run modes, Retry, an approval or Stop.
fn action(s: &App, p: &Pal, task: &TaskInfo, busy: bool, touch: bool) -> Option<El> {
    const KEY: &str = "board-detail-action";
    if task.status == TaskStatus::Todo {
        let start = super::card::start_control(s, p, task, busy, KEY.to_owned());
        return Some(if touch { start.h(TOUCH).center().fill(p.q.neutral) } else { start });
    }
    let (label, action, variant) = super::card::primary(task)?;
    let variant = match variant {
        _ if busy => ButtonVariant::Loading,
        // Alone in a foot, a button without an edge reads as a caption.
        ButtonVariant::Ghost if touch => ButtonVariant::Neutral,
        variant => variant,
    };
    let id = task.id.clone();
    let mut b = button(label, variant).disabled(busy);
    if !busy {
        b = b.on_press(move |s: &mut App, tx: &mut Tx| super::act(s, &id, action, tx));
    }
    Some(sized(b, &kit(p), touch).key(KEY).cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }))
}

fn project_name(s: &App, task: &TaskInfo) -> String {
    s.projects.iter().find(|project| project.directory == task.directory).map_or_else(|| task.directory.clone(), |project| project.name.to_string())
}

fn kind_picker(s: &App, p: &Pal, task: &TaskInfo, align: Align) -> El {
    let id = task.id.clone();
    super::kind::picker(s, p, "board-detail-kind", task.kind, align, move |s, kind, tx| super::set_task_kind(s, &id, kind, tx))
}

fn model_picker(s: &App, p: &Pal, task: &TaskInfo) -> El {
    let id = task.id.clone();
    super::models::picker(s, p, "board-detail-model", task.model.as_ref(), t!("board.model.default"), move |s, model, tx| {
        super::set_task_model(s, &id, model, tx)
    })
}

/// The tasks this one waits for, by title.
fn dependencies(task: &TaskInfo, tasks: &[TaskInfo]) -> Option<String> {
    let deps: Vec<&str> = task.depends_on.iter().filter_map(|id| tasks.iter().find(|t| t.id == *id)).map(|t| t.title.as_str()).collect();
    (!deps.is_empty()).then(|| [t!("board.detail.dependsOn"), " ", &deps.join(", ")].concat())
}

/// The stage trail, where the task runs, its model, and the tabs.
fn summary(s: &App, p: &Pal, task: &TaskInfo, detail: &Detail) -> El {
    let mut meta = row().w_full().gap(12.0).center_y().flex_wrap().child(text(project_name(s, task)).font(META).color(p.muted));
    if let Some(branch) = &task.branch {
        meta = meta.child(text(branch.clone()).font(MONO).color(p.muted).truncate());
    }
    if let Some(reference) = super::card::pull_reference(task) {
        meta = meta.child(text(reference).font(MONO).color(p.muted));
    }
    if let Some(link) = super::import::view::source_link(p, task, false) {
        meta = meta.child(link);
    }
    let tasks = &s.kernel.slots.get(&BOARD_STATE).tasks;
    if let Some(deps) = dependencies(task, tasks) {
        meta = meta.child(text(deps).font(META).color(p.muted).truncate());
    }
    meta = meta
        .child(spacer())
        .child(row().gap(8.0).center_y().child(kind_picker(s, p, task, Align::End)).child(model_picker(s, p, task)));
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
    let mut block = col()
        .key("board-detail-summary")
        .w_full()
        .px(24.0)
        .py(16.0)
        .gap(14.0)
        .child(super::card::trail(p, task, task.waiting_for(tasks)))
        .children(super::pr::detail_strip(s, p, task))
        .child(meta)
        .children(task.usage.as_ref().and_then(|u| super::usage::detail_row(p, u)));
    if let (TaskStatus::Failed, Some(error)) = (task.status, &task.error) {
        block = block.child(text(error.clone()).font(META).color(p.danger).w_full().wrap());
    }
    block.child(row().child(tabs))
}

/// What stands in for a task the list doesn't have: gone, or an address opened before the list came.
fn missing(st: &super::State) -> &'static str {
    match st.fetch {
        Fetch::Idle | Fetch::Pending { .. } if st.tasks.is_empty() => t!("board.loading"),
        _ => t!("board.detail.notFound"),
    }
}

// Narrow page ---------------------------------------------------------------------------------

fn narrow_page(s: &App, p: &Pal, width: f32) -> El {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Some(detail) = &st.detail else { return col() };
    let page = col().key("board-detail").w_full().h_full().min_h(0.0);
    let Some(task) = st.tasks.iter().find(|t| t.id == detail.id) else {
        let gone = text(missing(st)).font(BODY).color(p.muted).wrap();
        return page.child(narrow_bar(s, p, None, false, Vec::new())).child(col().w_full().padding(GUTTER).child(gone));
    };
    let busy = st.busy.iter().any(|b| b == &task.id);
    // Before the first layout there is no width: any phone's will do for that frame.
    let inner = if width > 0.0 { width.min(compact::MEASURE) - 2.0 * GUTTER } else { 288.0 };
    let editing = detail.editing && detail.tab == Tab::Description;
    let body = col().key("board-detail-body-col").w_full().px(GUTTER).pt(16.0).pb(24.0).child(tab_content(s, p, task, detail, busy, inner, true));
    // An edit has the title in a field of its own, and wants the height the keyboard leaves.
    let content = col()
        .w_full()
        .children((!editing).then(|| narrow_summary(s, p, task)))
        .child(narrow_tabs(p, task, detail).fill(p.bg_base).sticky_top(0.0))
        .child(body);
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_margin(super::editor::NARROW_SCROLL_MARGIN);
    // The overlay thumb: a gutter would take its width from the page's right side only.
    let scroll = session_view::scroller::scroller("board-detail-scroll").bar(session_view::scroller::Bar::ScrollView).build::<App>(p, viewport, compact::measured(content));
    let actions = foot(s, p, task, detail, busy);
    if compact::shape(s) == compact::Shape::Flat {
        return page.child(narrow_bar(s, p, Some(task), busy, actions)).child(scroll);
    }
    let foot = (!actions.is_empty()).then(|| compact::foot("board-detail-foot", p, actions));
    page.child(narrow_bar(s, p, Some(task), busy, Vec::new())).child(scroll).children(foot)
}

/// Back to the board, the task's session, a menu with the rest, and the foot's `actions` when the
/// page has no height for a foot.
fn narrow_bar(s: &App, p: &Pal, task: Option<&TaskInfo>, busy: bool, actions: Vec<El>) -> El {
    let back = row()
        .key("board-detail-back")
        .role("button")
        .label(t!("board.back"))
        .h(TOUCH)
        .pl(14.0)
        .pr(12.0)
        .gap(6.0)
        .center_y()
        .radius(8.0)
        .focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .on_press(super::close_task)
        .child(icon(&ic::ARROW_LEFT, 16.0).color(p.icon))
        .child(text(t!("board.back")).font(compact::TITLE).color(p.text));
    let mut items = vec![back, spacer()];
    if let Some(session) = task.and_then(|task| task.session_id.clone()) {
        items.push(compact::icon_button(p, "board-detail-session", &ic::SPEECH_BUBBLE, t!("board.action.openSession"), move |s, tx| {
            super::open_session(s, &session, tx);
        }));
    }
    items.extend(task.and_then(|task| more(p, task, busy)));
    if !actions.is_empty() {
        items.push(row().pl(4.0).pr(8.0).gap(8.0).center_y().children(actions.into_iter().map(|action| action.grow(0.0))));
    }
    compact::page_bar(s, "board-detail-header", p, items)
}

/// The overflow menu: the pull request, then Delete.
fn more(p: &Pal, task: &TaskInfo, busy: bool) -> Option<El> {
    const KEY: &str = "board-detail-more";
    let (id, url, deletable) = (task.id.clone(), task.pull_request.clone(), deletable(task, busy));
    if url.is_none() && !deletable {
        return None;
    }
    let open_label = super::card::open_pr_label(task);
    let open = move |s: &mut App, tx: &mut Tx| {
        let mut menu = Menu::new(t!("common.moreOptions")).align(rune::Align::End).gap(4.0);
        if url.is_some() {
            menu = menu.item(Item::new("pr", open_label).icon(&ic::ARROW_UP_RIGHT));
        }
        if url.is_some() && deletable {
            menu = menu.separator();
        }
        if deletable {
            menu = menu.item(Item::new("delete", t!("board.action.delete")).icon(&ic::OUTLINE_TRASH).danger(true));
        }
        let (id, url) = (id.clone(), url.clone());
        popup::open(s, menu, KEY, tx, move |s: &mut App, picked, tx| match (picked, &url) {
            (Some("pr"), Some(url)) => super::open_pr(url, tx),
            (Some("delete"), _) => super::delete(s, &id, tx),
            _ => {}
        });
    };
    Some(compact::icon_button(p, KEY, &ic::OUTLINE_DOTS, t!("common.moreOptions"), |_, _| {}).menu_button(KEY, open))
}

/// What the page is about: the whole title, the stage trail, what went wrong, where the task
/// runs, its kind and its model.
fn narrow_summary(s: &App, p: &Pal, task: &TaskInfo) -> El {
    let tasks = &s.kernel.slots.get(&BOARD_STATE).tasks;
    let error = task.error.as_ref().filter(|_| task.status == TaskStatus::Failed);
    let place = col()
        .w_full()
        .gap(2.0)
        .child(text(project_name(s, task)).font(META).color(p.muted).truncate())
        .children(task.branch.as_ref().map(|branch| text(branch.clone()).font(MONO).color(p.muted).w_full().wrap_anywhere()))
        .children(super::card::pull_reference(task).map(|reference| text(reference).font(MONO).color(p.muted)))
        .children(super::import::view::source_link(p, task, true));
    col()
        .key("board-detail-summary")
        .w_full()
        .px(GUTTER)
        .pt(16.0)
        .pb(8.0)
        .gap(12.0)
        .child(text(task.title.clone()).key("board-detail-title").role("heading").level(1).font(HEADING).color(p.text).w_full().wrap_anywhere())
        .child(super::card::trail(p, task, task.waiting_for(tasks)))
        .children(super::pr::detail_strip(s, p, task))
        .children(error.map(|error| text(error.clone()).font(META).color(p.danger).w_full().wrap_anywhere()))
        .children(dependencies(task, tasks).map(|deps| text(deps).font(META).color(p.muted).w_full().wrap()))
        .child(place)
        .child(row().w_full().gap(8.0).center_y().flex_wrap().child(kind_picker(s, p, task, Align::Start)).child(model_picker(s, p, task)))
        .children(task.usage.as_ref().and_then(|u| super::usage::detail_row(p, u)))
}

fn narrow_tabs(p: &Pal, task: &TaskInfo, detail: &Detail) -> El {
    let tab = |key: &str, label, count| compact::Tab { key: format!("board-tab-{key}"), label, count };
    let items = [
        tab("description", t!("board.tab.description"), None),
        tab("plan", t!("board.tab.plan"), None),
        tab("comments", t!("board.tab.comments"), Some(task.comments as usize)),
        tab("attachments", t!("board.tab.attachments"), Some(task.attachments as usize)),
    ];
    compact::tabs(p, "board-detail-tabs", &task.title, &items, Tab::ALL.iter().position(|tab| *tab == detail.tab), |s, i, tx| {
        if let Some(tab) = Tab::ALL.get(i) {
            super::set_tab(s, *tab, tx);
        }
    })
}

/// What a narrow page's foot is for. It holds one job at a time, so Retry never sits beside a
/// half-written comment's Send.
enum Foot {
    /// Cancel or Save the description.
    Editing,
    /// Send the comment being written.
    Sending,
    /// Comments with nothing written: the way to the composer, after the task's action.
    Commenting,
    /// The action the task waits for.
    Task,
}

impl Foot {
    fn of(s: &App, detail: &Detail) -> Self {
        let st = s.kernel.slots.get(&BOARD_STATE);
        match detail.tab {
            Tab::Description if detail.editing => Self::Editing,
            Tab::Comments if !st.comment.text.trim().is_empty() || super::editor::ui(st, Field::Comment).uploading > 0 => Self::Sending,
            Tab::Comments => Self::Commenting,
            _ => Self::Task,
        }
    }
}

fn foot(s: &App, p: &Pal, task: &TaskInfo, detail: &Detail, busy: bool) -> Vec<El> {
    let k = &kit(p);
    let action = || action(s, p, task, busy, true);
    match Foot::of(s, detail) {
        Foot::Editing => vec![cancel_button(k, true), save_button(s, k, true).grow(1.0)],
        Foot::Sending => vec![send_button(s, k, true).grow(1.0)],
        Foot::Commenting => {
            let write = button(t!("board.comment.send"), ButtonVariant::Neutral)
                .icon(&ic::COMMENT)
                .on_press(|s: &mut App, tx: &mut Tx| {
                    super::editor::set_preview(s, Field::Comment, false, tx);
                    tx.scroll_to_bottom("board-detail-scroll");
                });
            action().into_iter().chain([sized(write, k, true).key("board-comment-write").cursor(Cursor::Pointer).grow(1.0)]).collect()
        }
        Foot::Task => action().map(|action| action.grow(1.0)).into_iter().collect(),
    }
}

fn save_button(s: &App, k: &Kit, touch: bool) -> El {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let can_save = !st.edit_title.text.trim().is_empty() && super::editor::ui(st, Field::Edit).uploading == 0;
    sized(button(t!("board.detail.save"), ButtonVariant::Contrast).disabled(!can_save).on_press(super::save_edit), k, touch)
        .key("board-detail-save")
        .cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed })
}

fn cancel_button(k: &Kit, touch: bool) -> El {
    sized(button(t!("board.detail.cancel"), ButtonVariant::Ghost).on_press(super::cancel_edit), k, touch).key("board-detail-cancel").cursor(Cursor::Pointer)
}

fn send_button(s: &App, k: &Kit, touch: bool) -> El {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let can_send = !st.comment.text.trim().is_empty() && super::editor::ui(st, Field::Comment).uploading == 0;
    sized(button(t!("board.comment.send"), ButtonVariant::Contrast).disabled(!can_send).on_press(super::send_comment), k, touch)
        .key("board-comment-send")
        .cursor(if can_send { Cursor::Pointer } else { Cursor::NotAllowed })
}

// Tabs ----------------------------------------------------------------------------------------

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

fn description(s: &App, p: &Pal, task: &TaskInfo, detail: &Detail, busy: bool, inner: f32, touch: bool) -> El {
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
        let title = if touch { title.h(TOUCH) } else { title };
        let body = super::editor::view(
            s,
            p,
            Field::Edit,
            super::editor::Spec { label: t!("board.tab.description"), placeholder: t!("board.form.description"), rows: (12, 40), width: inner },
        );
        let form = col().w_full().gap(12.0).child(title).child(body);
        if touch {
            return form;
        }
        return form.child(row().w_full().gap(8.0).child(spacer()).child(cancel_button(k, false)).child(save_button(s, k, false)));
    }
    let describing = task.describe == Some(TaskDescribe::Running);
    let can_describe = !busy && !describing && !matches!(task.status, TaskStatus::Running | TaskStatus::Publishing);
    let id = task.id.clone();
    let mut generate = button(t!("board.detail.describe"), if describing { ButtonVariant::Loading } else { ButtonVariant::Neutral })
        .icon(&ic::BRAIN)
        .disabled(!can_describe);
    if can_describe {
        generate = generate.on_press(move |s: &mut App, tx: &mut Tx| super::describe(s, &id, tx));
    }
    let edit = sized(button(t!("board.detail.edit"), ButtonVariant::Neutral).icon(&ic::EDIT).disabled(describing).on_press(super::start_edit), k, touch)
        .key("board-detail-edit")
        .cursor(if describing { Cursor::NotAllowed } else { Cursor::Pointer });
    let generate = sized(generate, k, touch).key("board-detail-describe").cursor(if can_describe { Cursor::Pointer } else { Cursor::NotAllowed });
    let toolbar = row().w_full().gap(8.0);
    let toolbar = if touch { toolbar.child(generate.grow(1.0)).child(edit.grow(1.0)) } else { toolbar.child(spacer()).child(generate).child(edit) };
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

fn author(p: &Pal, who: TaskAuthor, name: Option<&str>) -> El {
    let (words, glyph, ink) = match who {
        TaskAuthor::User => (t!("board.author.user"), &ic::COMMENT, p.text),
        TaskAuthor::Agent => (t!("board.author.agent"), &ic::BRAIN, p.accent),
        TaskAuthor::Jev => (t!("board.author.jev"), &ic::OUTLINE_BRAIN, p.warning),
        TaskAuthor::External => (t!("board.author.external"), &ic::COMMENT, p.muted),
    };
    let words = name.map_or_else(|| words.to_owned(), |name| format!("@{name}"));
    row().gap(6.0).center_y().child(icon(glyph, 12.0).color(ink)).child(text(words).font(AUTHOR).color(p.text))
}

fn when(s: &App, ms: i64) -> String {
    crate::surfaces::automations::format::relative_time(ms, *s.now_ms)
}

fn comments(s: &App, p: &Pal, detail: &Detail, inner: f32, touch: bool) -> El {
    let k = &kit(p);
    let mut list = col().key("board-comments").w_full().gap(12.0);
    if !detail.loaded {
        list = list.child(Loader::new().build(k));
    } else if detail.comments.is_empty() {
        list = list.child(text(t!("board.comment.empty")).font(BODY).color(p.muted));
    }
    for comment in &detail.comments {
        list = list.child(comment_row(s, p, k, comment, inner, touch));
    }
    let field = super::editor::view(
        s,
        p,
        Field::Comment,
        super::editor::Spec { label: t!("board.comment.placeholder"), placeholder: t!("board.comment.placeholder"), rows: (3, 12), width: inner },
    );
    let composer = col().w_full().gap(8.0).child(field);
    let composer = if touch { composer } else { composer.child(row().w_full().child(spacer()).child(send_button(s, k, false))) };
    col().w_full().gap(20.0).child(list).child(composer)
}

fn comment_row(s: &App, p: &Pal, k: &Kit, comment: &TaskComment, inner: f32, touch: bool) -> El {
    let id = comment.id.clone();
    let mut delete = IconButton::new(&ic::OUTLINE_TRASH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(t!("board.comment.delete"))
        .on_press(move |s: &mut App, tx: &mut Tx| super::delete_comment(s, &id, tx))
        .build(k)
        .key(format!("board-comment-delete-{}", comment.id))
        .help(t!("board.comment.delete"))
        .cursor(rune::Cursor::Pointer);
    let mut card = col().key(format!("board-comment-{}", comment.id)).w_full().gap(6.0).padding(12.0);
    if touch {
        // The button's box reaches into the card's padding, so its glyph lines up with the text.
        delete = delete.size(TOUCH, TOUCH).mr(-12.0);
        card = card.gap(0.0).pt(0.0);
    }
    card
        .radius(10.0)
        .border(0.5, p.border)
        .child(row().w_full().gap(8.0).center_y().child(author(p, comment.author, comment.author_name.as_deref())).child(text(when(s, comment.created)).font(META).color(p.faint)).child(spacer()).child(delete))
        .child(super::editor::markdown(s, p, &comment.body, inner - 24.0))
}

fn size(bytes: u64) -> String {
    match bytes {
        b if b >= 1 << 20 => format!("{:.1} MB", b as f64 / f64::from(1 << 20)),
        b if b >= 1 << 10 => format!("{:.0} KB", b as f64 / 1024.0),
        b => format!("{b} B"),
    }
}

fn attachments(p: &Pal, detail: &Detail, touch: bool) -> El {
    let k = &kit(p);
    let uploading = detail.uploading > 0;
    let add = button(if uploading { t!("board.attachment.uploading") } else { t!("board.attachment.add") }, if uploading { ButtonVariant::Loading } else { ButtonVariant::Neutral })
        .icon(&ic::PLUS)
        .on_press(super::add_attachments);
    let add = sized(add, k, touch)
        .key("board-attachment-add")
        .cursor(Cursor::Pointer);
    let mut list = col().key("board-attachments").w_full().gap(8.0);
    if !detail.loaded {
        list = list.child(Loader::new().build(k));
    } else if detail.attachments.is_empty() {
        list = list.child(text(t!("board.attachment.empty")).font(BODY).color(p.muted).wrap());
    }
    for file in &detail.attachments {
        list = list.child(if touch { narrow_attachment(p, file) } else { attachment_row(p, k, file) });
    }
    let add = if touch { add.w_full() } else { row().w_full().child(spacer()).child(add) };
    col().w_full().gap(16.0).child(add).child(list)
}

fn attachment_glyph(file: &TaskAttachment) -> &'static rune::Icon {
    if file.mime.starts_with("image/") { &ic::PHOTO } else { &ic::FILE_DOCUMENT }
}

fn attachment_meta(file: &TaskAttachment) -> String {
    let who = match file.author {
        TaskAuthor::User => t!("board.author.user"),
        TaskAuthor::Agent => t!("board.author.agent"),
        TaskAuthor::Jev => t!("board.author.jev"),
        TaskAuthor::External => t!("board.author.external"),
    };
    format!("{} · {} · {who}", file.mime, size(file.size))
}

/// An attachment in a narrow window: the file itself is the download button, and Remove stands
/// past a rule at the other end.
fn narrow_attachment(p: &Pal, file: &TaskAttachment) -> El {
    let (blob, name) = (file.blob_id.clone(), file.name.clone());
    let save = row()
        .key(format!("board-attachment-save-{}", file.id))
        .role("button")
        .label([t!("board.attachment.open"), " ", &file.name].concat())
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .min_h(TOUCH)
        .px(12.0)
        .py(10.0)
        .gap(10.0)
        .center_y()
        .radius(8.0)
        .focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App, tx: &mut Tx| super::save_attachment(s, blob.clone(), name.clone(), tx))
        .child(icon(attachment_glyph(file), 16.0).color(p.icon_muted))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(text(file.name.clone()).font(BODY).color(p.text).w_full().wrap_anywhere().max_lines(2))
                .child(text(attachment_meta(file)).font(META).color(p.muted).w_full().wrap()),
        )
        .child(icon(&ic::DOWNLOAD, 16.0).color(p.icon_muted));
    let id = file.id.clone();
    let delete = compact::icon_button(p, &format!("board-attachment-delete-{}", file.id), &ic::OUTLINE_TRASH, t!("board.attachment.delete"), move |s, tx| {
        super::delete_attachment(s, &id, tx);
    });
    row()
        .key(format!("board-attachment-{}", file.id))
        .w_full()
        .radius(8.0)
        .border(0.5, p.border)
        .center_y()
        .child(save)
        .child(el().w(0.5).h(24.0).mx(4.0).fill(p.border).a11y_hidden())
        .child(delete)
}

fn attachment_row(p: &Pal, k: &Kit, file: &TaskAttachment) -> El {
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
    row()
        .key(format!("board-attachment-{}", file.id))
        .w_full()
        .gap(10.0)
        .px(12.0)
        .py(8.0)
        .radius(8.0)
        .border(0.5, p.border)
        .center_y()
        .child(icon(attachment_glyph(file), 16.0).color(p.icon_muted))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(text(file.name.clone()).font(BODY).color(p.text).truncate())
                .child(text(attachment_meta(file)).font(META).color(p.muted).truncate()),
        )
        .child(save)
        .child(delete)
}
