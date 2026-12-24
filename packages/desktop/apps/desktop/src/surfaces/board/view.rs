//! The board page: a header with the new-task form, then four columns of task cards. A narrow
//! window shows one column at a time, picked from tabs.

use opencode_i18n::t;
use opencode_kit::model::TaskInfo;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Align, Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, Loader};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::super::projects::{choices, task_project};
use super::source::Fetch;
use super::{BOARD_STATE, COLUMNS, Column, Need, State};

const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0).tracking(-0.04);
const COUNT: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04).features("'tnum' 1");
const COLUMN: TextStyle = TextStyle::new(12.0, 530.0).lh(16.0).tracking(-0.02);
const EMPTY_TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(20.0).tracking(-0.04);
const EMPTY_DESC: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);

fn rule(p: &Pal) -> El {
    el().w_full().h(0.5).fill(p.border).a11y_hidden()
}

pub fn page(s: &App, p: &Pal, panel_sz: [f32; 2]) -> El {
    let st = s.kernel.slots.get(&BOARD_STATE);
    if st.detail.is_some() {
        return super::detail::page(s, p, panel_sz[0]);
    }
    let compact = compact::on(s);
    let width = panel_sz[0];
    let listed = matches!(st.fetch, Fetch::Loaded { .. } | Fetch::Pending { .. }) && !st.tasks.is_empty();
    let body = match &st.fetch {
        _ if listed && compact => one_column(s, p, st, width),
        Fetch::Loaded { .. } | Fetch::Pending { .. } if !st.tasks.is_empty() => columns(s, p, &st.tasks, &st.busy),
        Fetch::Loaded { .. } => notice(s, p, Notice::Empty),
        Fetch::Idle | Fetch::Pending { .. } => notice(s, p, Notice::Loading),
        Fetch::Unsupported { .. } => notice(s, p, Notice::Unsupported),
        Fetch::Failed { .. } => notice(s, p, Notice::Failed),
    };
    let panel = col().key("board-panel").w_full().h_full().min_h(0.0);
    if compact {
        let new = new_button(s, p, ButtonVariant::Ghost).h(compact::TOUCH);
        let import = super::import::offered(s).then(|| {
            compact::icon_button(p, "board-import", &ic::DOWNLOAD, t!("board.import.open"), super::import::open).help(t!("board.import.open"))
        });
        let bar = if listed && compact::tabs_in_bar(width) {
            vec![compact::heading(p, "board-title", t!("board.title")).mr(8.0), column_tabs(p, st, true)]
        } else {
            vec![compact::title(p, "board-title", t!("board.title"), true)]
        };
        let bar = bar.into_iter().chain(import).chain([new]).collect();
        return panel.child(compact::page_bar(s, "board-header", p, bar)).child(body);
    }
    panel.child(header(s, p, st.tasks.len())).child(rule(p)).child(body)
}

fn new_button(s: &App, p: &Pal, variant: ButtonVariant) -> El {
    let has_project = !choices(s).is_empty();
    button(t!("board.new"), variant)
        .control_size(ControlSize::Small)
        .icon(&ic::PLUS)
        .disabled(!has_project)
        .on_press(|s: &mut App, tx: &mut Tx| super::open_new(s, tx))
        .build(&kit(p))
        .key("board-new")
        .help(if has_project { t!("board.new") } else { t!("board.noProject") })
        .cursor(if has_project { Cursor::Pointer } else { Cursor::NotAllowed })
        .no_window_drag()
}

fn import_button(p: &Pal) -> El {
    button(t!("board.import.open"), ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .icon(&ic::DOWNLOAD)
        .on_press(super::import::open)
        .build(&kit(p))
        .key("board-import")
        .help(t!("board.import.openHint"))
        .cursor(Cursor::Pointer)
        .no_window_drag()
}

fn header(s: &App, p: &Pal, count: usize) -> El {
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
        .children(super::import::offered(s).then(|| import_button(p)))
        .child(new_button(s, p, ButtonVariant::Neutral))
}

/// The least width of a touch card with another beside it, and the room between them.
const CARD_MIN_W: f32 = 264.0;
const CARD_GAP: f32 = 12.0;

pub(super) const fn scroll_key(column: Column) -> &'static str {
    match column {
        Column::Todo => "board-scroll-todo",
        Column::Progress => "board-scroll-progress",
        Column::Review => "board-scroll-review",
        Column::Done => "board-scroll-done",
    }
}

fn cards(st: &State, column: Column) -> impl Iterator<Item = &TaskInfo> {
    st.tasks.iter().filter(move |task| Column::of(task) == column)
}

/// The columns as tabs, in the page's bar or in a row of their own under it.
fn column_tabs(p: &Pal, st: &State, in_bar: bool) -> El {
    let picked = st.column.unwrap_or(Column::Todo);
    let items = COLUMNS.map(|column| compact::Tab {
        key: format!("board-tab-{}", column.key()),
        label: column.title(),
        count: Some(cards(st, column).count()),
    });
    let marks = COLUMNS.map(|column| {
        cards(st, column).filter_map(Need::of).max().map(|need| match need {
            Need::Approval => compact::Mark { ink: p.warning, words: t!("board.needsYou") },
            Need::Failed => compact::Mark { ink: p.danger, words: t!("board.status.failed") },
        })
    });
    let at = COLUMNS.iter().position(|column| *column == picked);
    let pick = |s: &mut App, i: usize, tx: &mut Tx| super::pick_column(s, COLUMNS[i], tx);
    if in_bar {
        return compact::bar_tabs(p, "board-columns", t!("board.title"), &items, &marks, at, pick);
    }
    compact::marked_tabs(p, "board-columns", t!("board.title"), &items, &marks, at, pick)
}

/// The touch board: the picked column across the page, its cards as many abreast as fit.
fn one_column(s: &App, p: &Pal, st: &State, width: f32) -> El {
    let picked = st.column.unwrap_or(Column::Todo);
    let page = col().w_full().grow(1.0).shrink().min_h(0.0).children((!compact::tabs_in_bar(width)).then(|| column_tabs(p, st, false)));
    if cards(st, picked).next().is_none() {
        let words = match picked {
            Column::Todo => t!("board.empty.todo"),
            Column::Progress => t!("board.empty.progress"),
            Column::Review => t!("board.empty.review"),
            Column::Done => t!("board.empty.done"),
        };
        return page.child(
            col()
                .key(format!("board-column-{}", picked.key()))
                .w_full()
                .grow(1.0)
                .center()
                .px(24.0)
                .child(text(words).font(EMPTY_DESC).color(p.muted).align(Align::Center).wrap()),
        );
    }
    let abreast = (((width - 2.0 * compact::GUTTER + CARD_GAP) / (CARD_MIN_W + CARD_GAP)) as usize).clamp(1, 3);
    let tasks: Vec<&TaskInfo> = cards(st, picked).collect();
    let content = col().w_full().px(compact::GUTTER).py(12.0).gap(CARD_GAP).children(tasks.chunks(abreast).map(|line| {
        let cell = || col().grow(1.0).flex_basis(0.0).min_w(0.0);
        let filled = line.iter().map(|task| {
            let card = super::card::compact(s, p, task, task.waiting_for(&st.tasks), &task_project(s, task), st.busy.contains(&task.id));
            cell().child(card.grow(1.0))
        });
        row().w_full().gap(CARD_GAP).children(filled).children((line.len()..abreast).map(|_| cell()))
    }));
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0);
    page.child(
        col()
            .key(format!("board-column-{}", picked.key()))
            .role("list")
            .label(picked.title())
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            // An overlay bar: the default one takes its gutter from the cards' right side.
            .child(session_view::scroller::scroller(scroll_key(picked)).bar(session_view::scroller::Bar::ScrollView).build::<App>(p, viewport, content)),
    )
}

fn columns(s: &App, p: &Pal, tasks: &[TaskInfo], busy: &[String]) -> El {
    let mut lanes = row().key("board-columns").w_full().grow(1.0).shrink().min_h(0.0);
    for (i, column) in COLUMNS.into_iter().enumerate() {
        let cards: Vec<&TaskInfo> = tasks.iter().filter(|task| Column::of(task) == column).collect();
        if i > 0 {
            lanes = lanes.child(el().w(0.5).h_full().fill(p.border).a11y_hidden());
        }
        let content = col().w_full().px(10.0).pb(12.0).gap(8.0).children(
            cards
                .iter()
                .map(|task| super::card::view(s, p, task, task.waiting_for(tasks), &task_project(s, task), busy.contains(&task.id))),
        );
        let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
        let scroll = session_view::scroller::scroller(scroll_key(column)).build::<App>(p, viewport, content);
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
        let description = if choices(s).is_empty() { t!("board.noProject") } else { t!("board.empty.description") };
        copy = copy.child(text(description).font(EMPTY_DESC).color(p.muted).align(Align::Center).wrap());
        if choices(s).is_empty() {
            let new = button(t!("projects.new"), ButtonVariant::Neutral)
                .icon(&ic::PLUS)
                .on_press(crate::surfaces::projects::open_new)
                .build(&kit(p))
                .key("board-new-project")
                .cursor(Cursor::Pointer);
            copy = copy.child(if compact::on(s) { new.h(compact::TOUCH) } else { new }.mt(8.0));
        }
    }
    col().key("board-empty").w_full().grow(1.0).shrink().min_h(0.0).center().child(
        col().w_full().max_w(440.0).px(24.0).gap(8.0).items_center().child(glyph).child(copy),
    )
}
