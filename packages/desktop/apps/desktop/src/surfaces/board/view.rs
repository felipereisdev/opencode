//! The board page: a header with the new-task form, then four columns of task cards.

use opencode_i18n::t;
use opencode_kit::model::TaskInfo;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Align, Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Loader, TextArea, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;

use super::source::Fetch;
use super::{BOARD_STATE, COLUMNS, Column, Form};

const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0).tracking(-0.04);
const COUNT: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04).features("'tnum' 1");
const COLUMN: TextStyle = TextStyle::new(12.0, 530.0).lh(16.0).tracking(-0.02);
const LABEL: TextStyle = TextStyle::new(12.0, 500.0).lh(16.0);
const EMPTY_TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(20.0).tracking(-0.04);
const EMPTY_DESC: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);

fn rule(p: &Pal) -> El {
    el().w_full().h(0.5).fill(p.border).a11y_hidden()
}

pub fn page(s: &App, p: &Pal, _panel_sz: [f32; 2]) -> El {
    let st = s.kernel.slots.get(&BOARD_STATE);
    let body = match &st.fetch {
        Fetch::Loaded { .. } | Fetch::Pending { .. } if !st.tasks.is_empty() => columns(s, p, &st.tasks, &st.busy),
        Fetch::Loaded { .. } => notice(s, p, Notice::Empty),
        Fetch::Idle | Fetch::Pending { .. } => notice(s, p, Notice::Loading),
        Fetch::Unsupported { .. } => notice(s, p, Notice::Unsupported),
        Fetch::Failed { .. } => notice(s, p, Notice::Failed),
    };
    col()
        .key("board-panel")
        .w_full()
        .h_full()
        .min_h(0.0)
        .child(header(s, p, st.tasks.len()))
        .child(rule(p))
        .children(matches!(st.form, Form::Open { .. }).then(|| form(s, p)))
        .child(body)
}

fn header(s: &App, p: &Pal, count: usize) -> El {
    let has_project = !s.projects.is_empty();
    let new = button(t!("board.new"), ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .icon(&ic::PLUS)
        .disabled(!has_project)
        .on_press(|s: &mut App, tx: &mut Tx| super::open_form(s, tx))
        .build(&kit(p))
        .key("board-new")
        .help(if has_project { t!("board.new") } else { t!("board.noProject") })
        .cursor(if has_project { Cursor::Pointer } else { Cursor::NotAllowed })
        .no_window_drag();
    row()
        .key("board-header")
        .w_full()
        .h(64.0)
        .pl(16.0)
        .pr(12.0)
        .gap(8.0)
        .center_y()
        .window_drag()
        .child(crate::view::sidebar::collapsed_slot(s))
        .child(text(t!("board.title")).key("board-title").role("heading").level(1).font(TITLE).color(p.text))
        .children((count > 0).then(|| text(count.to_string()).font(COUNT).color(p.muted)))
        .child(spacer())
        .child(new)
}

fn form(s: &App, p: &Pal) -> El {
    let k = &kit(p);
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Form::Open { directory } = &st.form else { return el() };
    let projects = s.projects.iter().map(|project| {
        let selected = project.directory == *directory;
        let dir = project.directory.clone();
        button(project.name.as_str(), if selected { ButtonVariant::Neutral } else { ButtonVariant::GhostMuted })
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App, tx: &mut Tx| super::pick_project(s, dir.clone(), tx))
            .build(k)
            .key(format!("board-form-project-{}", project.id))
            .help(project.directory.as_str())
            .cursor(Cursor::Pointer)
    });
    let title = TextInput::new(&st.title)
        .width(None)
        .placeholder(t!("board.form.title"))
        .label(t!("board.form.title"))
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&BOARD_STATE).title)
        .on_submit(super::submit_form)
        .build(k)
        .key("board-form-title");
    let description = TextArea::new(&st.description)
        .width(None)
        .auto_grow(3, 8)
        .return_inserts_newline(true)
        .placeholder(t!("board.form.description"))
        .label(t!("board.form.description"))
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&BOARD_STATE).description)
        .build(k)
        .key("board-form-description");
    let can_create = !st.title.text.trim().is_empty();
    let create = button(t!("board.form.create"), ButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .disabled(!can_create)
        .on_press(super::submit_form)
        .build(k)
        .key("board-form-create")
        .cursor(if can_create { Cursor::Pointer } else { Cursor::NotAllowed });
    let cancel = button(t!("board.form.cancel"), ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(super::close_form)
        .build(k)
        .key("board-form-cancel")
        .cursor(Cursor::Pointer);
    col()
        .key("board-form")
        .w_full()
        .child(
            col()
                .w_full()
                .max_w(720.0)
                .px(16.0)
                .py(14.0)
                .gap(10.0)
                .child(
                    row()
                        .w_full()
                        .gap(6.0)
                        .center_y()
                        .flex_wrap()
                        .child(text(t!("board.form.project")).font(LABEL).color(p.muted).pr(4.0))
                        .children(projects),
                )
                .child(title)
                .child(description)
                .child(row().w_full().gap(6.0).child(spacer()).child(cancel).child(create)),
        )
        .child(rule(p))
}

fn columns(s: &App, p: &Pal, tasks: &[TaskInfo], busy: &[String]) -> El {
    let project_name = |task: &TaskInfo| {
        s.projects
            .iter()
            .find(|project| project.id == task.project_id || project.directory == task.directory)
            .map_or_else(|| task.directory.rsplit('/').next().unwrap_or_default().to_owned(), |project| project.name.clone())
    };
    let mut lanes = row().key("board-columns").w_full().grow(1.0).shrink().min_h(0.0);
    for (i, column) in COLUMNS.into_iter().enumerate() {
        let cards: Vec<&TaskInfo> = tasks.iter().filter(|task| Column::of(task) == column).collect();
        if i > 0 {
            lanes = lanes.child(el().w(0.5).h_full().fill(p.border).a11y_hidden());
        }
        let content = col().w_full().px(10.0).pb(12.0).gap(8.0).children(
            cards
                .iter()
                .map(|task| super::card::view(p, task, &project_name(task), busy.contains(&task.id))),
        );
        let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
        let scroll = session_view::scroller::scroller(match column {
            Column::Todo => "board-scroll-todo",
            Column::Progress => "board-scroll-progress",
            Column::Review => "board-scroll-review",
            Column::Done => "board-scroll-done",
        })
        .build::<App>(p, viewport, content);
        lanes = lanes.child(
            col()
                .key(format!("board-column-{}", column.key()))
                .role("list")
                .label(column.title())
                .grow(1.0)
                .flex_basis(0.0)
                .min_w(0.0)
                .h_full()
                .child(
                    row()
                        .w_full()
                        .h(40.0)
                        .px(16.0)
                        .gap(6.0)
                        .center_y()
                        .child(text(column.title()).font(COLUMN).color(p.text))
                        .child(text(cards.len().to_string()).font(COUNT).color(p.muted)),
                )
                .child(scroll),
        );
    }
    lanes
}

enum Notice {
    Empty,
    Loading,
    Unsupported,
    Failed,
}

fn notice(s: &App, p: &Pal, notice: Notice) -> El {
    let heading = match notice {
        Notice::Empty => t!("board.empty.title"),
        Notice::Loading => t!("board.loading"),
        Notice::Unsupported => t!("board.unsupported"),
        Notice::Failed => t!("board.loadFailed"),
    };
    let glyph = match notice {
        Notice::Loading => Loader::new().size(16.0).build(&kit(p)),
        _ => icon(&super::BOARD, 16.0).color(p.icon_muted),
    };
    let mut copy = col()
        .w_full()
        .gap(4.0)
        .items_center()
        .child(text(heading).role("heading").level(2).font(EMPTY_TITLE).color(p.text).align(Align::Center).wrap());
    if matches!(notice, Notice::Empty) {
        let description = if s.projects.is_empty() { t!("board.noProject") } else { t!("board.empty.description") };
        copy = copy.child(text(description).font(EMPTY_DESC).color(p.muted).align(Align::Center).wrap());
    }
    col().key("board-empty").w_full().grow(1.0).shrink().min_h(0.0).center().child(
        col().w_full().max_w(440.0).px(24.0).gap(8.0).items_center().child(glyph).child(copy),
    )
}
