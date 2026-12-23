//! The Pages tab: the page list (or the search hits) on the left, and the selected page, or its
//! editor, on the right.

use opencode_i18n::t;
use opencode_kit::model::{WikiPage, WikiPageSummary, WikiSearchHit};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextStyle, Tx, col, el, row, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Loader};
use rune_theme_opencode::icons as ic;

use opencode_ui::focus::FocusExt as _;

use crate::App;
use crate::surfaces::compact;

use super::view::{Notice, Size, notice, rule};
use super::{Mode, State, WIKI_STATE};

/// The list column's width.
const LIST_W: f32 = 300.0;
const ITEM_TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const ITEM_SUMMARY: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const SECTION: TextStyle = TextStyle::new(11.5, 500.0).lh(16.0);
const TITLE: TextStyle = TextStyle::new(18.0, 600.0).lh(24.0).tracking(-0.2);
const SUMMARY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02).features("'tnum' 1");
const MONO: TextStyle = TextStyle::new(11.5, 440.0).lh(16.0).mono();
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);

/// The scroller the list or the hits show in.
pub(super) fn list_key(st: &State) -> &'static str {
    if searching(st) { "wiki-hits-scroll" } else { "wiki-list-scroll" }
}

/// Whether the hits take the list's place.
pub(super) fn searching(st: &State) -> bool {
    !st.query.text.trim().is_empty()
}

pub(super) fn view(s: &App, p: &Pal, width: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let searching = searching(st);
    // An empty wiki shows its explanation, or the editor for its first page, across the page.
    if st.pages.is_empty() && !searching {
        return match st.mode {
            Mode::New => scroll(p, "wiki-new-scroll", super::editor::view(s, p, (width - 48.0).max(320.0))),
            // Restoring is the way back when every page was deleted.
            Mode::Deleted => scroll(p, "wiki-deleted-scroll", super::history::view(s, p, (width - 48.0).max(320.0))),
            _ if super::proactive(s) => notice(p, Notice::Scannable { running: super::scanning(st) }),
            _ => notice(p, Notice::Empty),
        };
    }
    let right_w = (width - LIST_W - 0.5).max(360.0);
    let inner = (right_w - 48.0).max(320.0);
    let right = match st.mode {
        Mode::New | Mode::Edit => scroll(p, "wiki-edit-scroll", super::editor::view(s, p, inner)),
        Mode::History | Mode::Deleted => scroll(p, "wiki-history-scroll", super::history::view(s, p, inner)),
        Mode::List | Mode::Page => detail(s, p, inner),
    };
    let list = if searching { hits(s, p) } else { pages(s, p) };
    row()
        .key("wiki-pages")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(col().key("wiki-list-col").w(LIST_W).h_full().min_h(0.0).child(list))
        .child(el().w(0.5).h_full().fill(p.border).a11y_hidden())
        .child(col().key("wiki-page-col").grow(1.0).min_w(0.0).h_full().min_h(0.0).child(right))
}

fn scroll(p: &Pal, key: &'static str, content: El) -> El {
    let body = col().w_full().px(24.0).py(20.0).child(content);
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    session_view::scroller::scroller(key).build::<App>(p, viewport, col().w_full().child(body))
}

fn list_scroll(p: &Pal, key: &'static str, content: El) -> El {
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    session_view::scroller::scroller(key).build::<App>(p, viewport, col().w_full().px(8.0).py(8.0).gap(2.0).child(content))
}

/// One row of the list, highlighted when its page is open.
fn item(p: &Pal, key: String, slug: &str, selected: bool, lines: Vec<El>, size: Size) -> El {
    let target = slug.to_owned();
    let item = col()
        .key(key)
        .w_full()
        .min_w(0.0)
        .px(10.0)
        .py(8.0)
        .gap(2.0)
        .radius(8.0)
        .fill(if selected { p.row_active } else { rune::Color::TRANSPARENT })
        .hover(if selected { p.row_active } else { p.hover })
        .role("button")
        .a11y_selected(selected)
        .focus_inset(p)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App, tx: &mut Tx| super::select(s, &target, tx))
        .children(lines);
    match size {
        Size::Small => item,
        Size::Touch => item.py(10.0).min_h(compact::TOUCH).justify_center(),
    }
}

fn pages(s: &App, p: &Pal) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    list_scroll(p, list_key(st), page_rows(st, p, st.selected.as_deref(), Size::Small))
}

pub(super) fn page_rows(st: &State, p: &Pal, selected: Option<&str>, size: Size) -> El {
    let rows = st.pages.iter().map(|page: &WikiPageSummary| {
        let mut lines = vec![text(page.title.clone()).font(ITEM_TITLE).color(p.text).w_full().truncate()];
        if !page.summary.is_empty() {
            lines.push(text(page.summary.clone()).font(ITEM_SUMMARY).color(p.muted).w_full().wrap().max_lines(2));
        }
        item(p, format!("wiki-page-{}", page.slug), &page.slug, selected == Some(page.slug.as_str()), lines, size)
    });
    col().key("wiki-list").role("list").label(t!("wiki.tab.pages")).w_full().gap(2.0).children(rows)
}

fn hits(s: &App, p: &Pal) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    hits_note(st, p).unwrap_or_else(|| list_scroll(p, list_key(st), hit_rows(st, p, st.selected.as_deref(), Size::Small)))
}

/// What shows while there is no hit: the search still runs, or found nothing.
pub(super) fn hits_note(st: &State, p: &Pal) -> Option<El> {
    if !st.hits.is_empty() {
        return None;
    }
    let fresh = st.searched == st.query.text.trim();
    let words = if st.searching || !fresh { t!("wiki.search.searching") } else { t!("wiki.search.empty") };
    let mut note = row().key("wiki-hits-empty").w_full().px(16.0).py(14.0).gap(8.0).center_y();
    if st.searching {
        note = note.child(Loader::new().size(12.0).build(&kit(p)));
    }
    Some(note.child(text(words).font(ITEM_SUMMARY).color(p.muted).wrap().shrink().min_w(0.0)))
}

pub(super) fn hit_rows(st: &State, p: &Pal, selected: Option<&str>, size: Size) -> El {
    let rows = st.hits.iter().map(|hit: &WikiSearchHit| {
        let mut lines = vec![text(hit.title.clone()).font(ITEM_TITLE).color(p.text).w_full().truncate()];
        if let Some(section) = &hit.section {
            lines.push(text(format!("§ {section}")).font(SECTION).color(p.accent).w_full().truncate());
        }
        if !hit.snippet.is_empty() {
            lines.push(text(hit.snippet.clone()).font(ITEM_SUMMARY).color(p.muted).w_full().wrap().max_lines(3));
        }
        item(p, format!("wiki-hit-{}", hit.slug), &hit.slug, selected == Some(hit.slug.as_str()), lines, size)
    });
    col().key("wiki-hits").role("list").label(t!("wiki.search")).w_full().gap(2.0).children(rows)
}

fn detail(s: &App, p: &Pal, inner: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    match open_page(st) {
        Some(page) => scroll(p, "wiki-page-scroll", page_body(s, p, page, inner, busy(st, page))),
        None => absent(st, p),
    }
}

/// The selected page, once read.
pub(super) fn open_page(st: &State) -> Option<&WikiPage> {
    st.page.as_ref().filter(|page| Some(page.info.slug.as_str()) == st.selected.as_deref())
}

/// Whether `page` has an action in flight.
pub(super) fn busy(st: &State, page: &WikiPage) -> bool {
    st.busy.contains(&page.info.slug)
}

/// What stands in for the page: none picked, one that is gone, or one still being read.
pub(super) fn absent(st: &State, p: &Pal) -> El {
    if st.selected.is_none() {
        return centered(p, text(t!("wiki.select")).font(BODY).color(p.muted));
    }
    if st.page_missing {
        return centered(p, text(t!("wiki.page.notFound")).font(BODY).color(p.muted));
    }
    centered(p, Loader::new().size(16.0).build(&kit(p)))
}

fn centered(_p: &Pal, child: El) -> El {
    col().key("wiki-page-empty").w_full().grow(1.0).min_h(0.0).center().padding(24.0).child(child)
}

fn page_body(s: &App, p: &Pal, page: &WikiPage, inner: f32, busy: bool) -> El {
    let k = &kit(p);
    let info = &page.info;
    let edit = button(t!("wiki.page.edit"), ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .icon(&ic::EDIT)
        .disabled(busy)
        .on_press(super::start_edit)
        .build(k)
        .key("wiki-page-edit")
        .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer });
    let history = button(t!("wiki.history.title"), ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(super::open_history)
        .build(k)
        .key("wiki-page-history")
        .cursor(Cursor::Pointer);
    let delete = IconButton::new(&ic::OUTLINE_TRASH)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .label(t!("wiki.page.delete"))
        .disabled(busy)
        .on_press(super::ask_delete)
        .build(k)
        .key("wiki-page-delete")
        .help(t!("wiki.page.delete"))
        .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer });
    let mut actions = row().gap(6.0).center_y();
    // The first version has none before it.
    if info.version > 1 {
        actions = actions.child(history);
    }
    let top = row().w_full().gap(12.0).child(heading(p, info)).child(actions.child(edit).child(delete));
    col().key("wiki-page").w_full().gap(14.0).child(top).children(article(s, p, page, inner))
}

/// The page's title and summary.
fn heading(p: &Pal, info: &WikiPageSummary) -> El {
    let mut heading = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(6.0)
        .child(text(info.title.clone()).key("wiki-page-title").role("heading").level(2).font(TITLE).color(p.text).w_full().wrap());
    if !info.summary.is_empty() {
        heading = heading.child(text(info.summary.clone()).font(SUMMARY).color(p.muted).w_full().wrap());
    }
    heading
}

/// A phone's page: its actions are in the bar, so the title takes the whole width.
pub(super) fn phone_body(s: &App, p: &Pal, page: &WikiPage, inner: f32) -> El {
    col().key("wiki-page").w_full().gap(14.0).child(row().w_full().child(heading(p, &page.info))).children(article(s, p, page, inner))
}

/// The page under its heading: slug, version and age, then its content `inner` wide.
fn article(s: &App, p: &Pal, page: &WikiPage, inner: f32) -> [El; 3] {
    let info = &page.info;
    let updated = crate::surfaces::automations::format::relative_time(info.updated, *s.now_ms);
    let meta = row()
        .key("wiki-page-meta")
        .w_full()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .child(text(info.slug.clone()).font(MONO).color(p.muted).truncate())
        .child(text(t!("wiki.page.version", version = info.version.to_string())).font(META).color(p.muted))
        .child(text(t!("wiki.page.updated", when = updated)).font(META).color(p.muted));
    let content = if page.content.trim().is_empty() {
        text(t!("wiki.page.emptyContent")).font(BODY).color(p.muted)
    } else {
        crate::board::editor::markdown(s, p, &page.content, inner)
    };
    [meta, rule(p), col().key("wiki-page-content").w_full().pt(4.0).child(content)]
}
