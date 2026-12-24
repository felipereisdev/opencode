//! The wiki in a narrow window, one screen at a time: the list (the project, search, and the Pages
//! and Proposals tabs), and what opens from it over the whole page, with a way back: a page, the
//! editor, a page's earlier versions, or the deleted pages. [`Mode`] tells which one shows. A
//! window with room for it ([`Shape::Open`]) keeps the list beside the page it opens.

use opencode_feature_projects::offered_projects;
use opencode_i18n::t;
use opencode_kit::model::WikiPage;
use opencode_ui::palette::Pal;
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::button;
use opencode_ui::focus::FocusExt as _;
use rune::{Align, Color, Cursor, El, TextStyle, Tx, col, el, row, spacer, text};
use rune_kit::ButtonVariant;
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact::{self, GUTTER, Shape, TOUCH};

use super::source::Fetch;
use super::view::{Notice, Size, deleted_count, note};
use super::{Filter, Mode, State, Tab, WIKI_STATE};

/// The list screen's menu, and the page's.
const LIST_MENU: &str = "wiki-more";
const PAGE_MENU: &str = "wiki-page-more";
const CHOICE: TextStyle = TextStyle::new(13.0, 500.0).lh(16.0).tracking(-0.04);

pub(super) fn view(s: &App, p: &Pal, width: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let inner = width.min(compact::MEASURE) - 2.0 * GUTTER;
    let screen = match (st.tab, st.mode) {
        (Tab::Pages, Mode::Page) if beside(s, st) => home(s, p, width),
        (Tab::Proposals, _) | (Tab::Pages, Mode::List) => home(s, p, width),
        (Tab::Pages, Mode::Page) => page(s, p, inner),
        (Tab::Pages, Mode::Edit | Mode::New) => editor(s, p, inner),
        (Tab::Pages, Mode::History | Mode::Deleted) => versions(s, p, inner),
    };
    screen.key("wiki-panel").w_full().h_full().min_h(0.0)
}

fn scroll(p: &Pal, key: &'static str, content: El) -> El {
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    session_view::scroller::scroller(key).bar(session_view::scroller::Bar::ScrollView).build::<App>(p, viewport, content)
}

/// A screen's content, inset from the window's sides.
fn inset(content: El) -> El {
    compact::measured(col().px(GUTTER).py(16.0).child(content))
}

/// Whether the page shows beside the list rather than over it.
fn beside(s: &App, st: &State) -> bool {
    compact::shape(s) == Shape::Open && matches!(body(s, st), Body::Pages | Body::Hits)
}

fn back(p: &Pal) -> El {
    compact::icon_button(p, "wiki-back", &ic::ARROW_LEFT, t!("wiki.history.back"), super::leave)
}

// The list -------------------------------------------------------------------------------------

/// What the list screen shows under its tabs.
enum Body<'a> {
    /// Nothing to list, and why.
    Note(Notice),
    /// The project's first page is still to come: how it gets one is in the foot.
    FirstPage(Notice),
    Pages,
    Hits,
    Proposals(&'a [opencode_kit::model::WikiProposal]),
}

fn body<'a>(s: &App, st: &'a State) -> Body<'a> {
    match (&st.fetch, st.tab) {
        _ if offered_projects(s).is_empty() => Body::Note(Notice::NoProject),
        (Fetch::Unsupported, _) => Body::Note(Notice::Unsupported),
        (Fetch::Failed(_), _) => Body::Note(Notice::Failed),
        (Fetch::Idle | Fetch::Pending, _) => Body::Note(Notice::Loading),
        (Fetch::Loaded, Tab::Proposals) => super::proposals::listed(st).map_or_else(Body::Note, Body::Proposals),
        (Fetch::Loaded, Tab::Pages) if super::page::searching(st) => Body::Hits,
        (Fetch::Loaded, Tab::Pages) if !st.pages.is_empty() => Body::Pages,
        (Fetch::Loaded, Tab::Pages) if super::proactive(s) => Body::FirstPage(Notice::Scannable { running: super::scanning(st) }),
        (Fetch::Loaded, Tab::Pages) => Body::FirstPage(Notice::Empty),
    }
}

fn home(s: &App, p: &Pal, width: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let body = body(s, st);
    let has_project = !offered_projects(s).is_empty();
    let first = matches!(body, Body::FirstPage(_));
    let searches = has_project && !first && st.tab == Tab::Pages;
    // The project's name gives way in the bar, never the title.
    let title = compact::heading(p, "wiki-title", t!("wiki.title"));
    let mut bar = vec![title];
    if has_project {
        let project = super::view::project_menu(s, p).h(TOUCH);
        let project = row().shrink().min_w(0.0).pl(4.0).child(project);
        bar.push(if compact::tabs_in_bar(width) { project.max_w(width * 0.3) } else { project.grow(1.0) });
    }
    let in_bar = has_project && compact::tabs_in_bar(width);
    if in_bar {
        bar.push(tabs(st, p, true));
    }
    bar.extend(list_menu(s, p));
    // The first page's own New page button is in the foot.
    if has_project && !first {
        bar.push(compact::icon_button(p, "wiki-new", &ic::PLUS, t!("wiki.new"), super::open_new));
    }
    let mut out = col().child(compact::page_bar(s, "wiki-bar", p, bar));
    if has_project && !in_bar {
        out = out.child(tabs(st, p, false));
    }
    let search = searches.then(|| row().w_full().px(GUTTER).pt(8.0).child(super::view::search(st, p, None, TOUCH)));
    if beside(s, st) {
        return out.child(split(s, p, st, search, width));
    }
    out = out.children(search);
    // A search looks past how the scan went.
    let scan = (st.fetch == Fetch::Loaded && super::proactive(s) && !matches!(body, Body::Hits))
        .then(|| super::scan::line(s, p, Size::Touch))
        .flatten();
    let filters = (st.tab == Tab::Proposals && st.fetch == Fetch::Loaded).then(|| filters(p, st.filter));
    let lead: Vec<El> = scan.into_iter().chain(filters).collect();
    match body {
        Body::Note(why) => out.child(above(lead)).child(note(p, why, None)),
        Body::FirstPage(why) => {
            let scan = matches!(why, Notice::Scannable { running: false }).then(|| super::scan::start_button(p, Size::Touch).grow(1.0));
            let variant = if scan.is_some() { ButtonVariant::Neutral } else { ButtonVariant::Contrast };
            let new = Size::Touch.build(p, button(t!("wiki.new"), variant).icon(&ic::PLUS).on_press(super::open_new));
            let new = new.key("wiki-new").grow(1.0).cursor(Cursor::Pointer);
            out.child(above(lead)).child(note(p, why, None)).child(compact::foot("wiki-foot", p, std::iter::once(new).chain(scan).collect()))
        }
        // The rows' own padding brings their words to the gutter.
        Body::Pages => out.child(scroll(
            p,
            super::page::list_key(st),
            col().w_full().py(8.0).child(above(lead)).child(col().w_full().px(GUTTER - 10.0).child(super::page::page_rows(st, p, None, Size::Touch))),
        )),
        Body::Hits => out.child(super::page::hits_note(st, p).unwrap_or_else(|| {
            scroll(p, super::page::list_key(st), col().w_full().px(GUTTER - 10.0).py(8.0).child(super::page::hit_rows(st, p, None, Size::Touch)))
        })),
        Body::Proposals(list) => out.child(scroll(
            p,
            "wiki-proposals-scroll",
            compact::measured(
                col().px(GUTTER).pt(8.0).pb(16.0).child(
                    col().w_full().gap(8.0).children(lead).child(super::proposals::cards(s, p, list, width.min(compact::MEASURE) - 2.0 * GUTTER, Size::Touch)),
                ),
            ),
        )),
    }
}

/// The list and, beside it, the page picked from it, with that page's own actions over it.
fn split(s: &App, p: &Pal, st: &State, search: Option<El>, width: f32) -> El {
    let list_w = (width * 0.38).clamp(220.0, 280.0).round();
    let selected = st.selected.as_deref();
    let rows = |rows: El| scroll(p, super::page::list_key(st), col().w_full().px(GUTTER - 10.0).py(8.0).child(rows));
    let list = if super::page::searching(st) {
        super::page::hits_note(st, p).unwrap_or_else(|| rows(super::page::hit_rows(st, p, selected, Size::Touch)))
    } else {
        rows(super::page::page_rows(st, p, selected, Size::Touch))
    };
    let scan = super::proactive(s).then(|| super::scan::line(s, p, Size::Touch)).flatten();
    let inner = (width - list_w - 0.5).min(compact::MEASURE) - 2.0 * GUTTER;
    let page = match super::page::open_page(st) {
        Some(page) => {
            let actions = row().w_full().h(TOUCH).px(4.0).mt(4.0).child(spacer()).children(page_actions(s, p, page));
            let body = compact::measured(col().px(GUTTER).pb(16.0).child(super::page::phone_body(s, p, page, inner)));
            col().w_full().h_full().min_h(0.0).child(actions).child(scroll(p, "wiki-page-scroll", body))
        }
        None => super::page::absent(st, p),
    };
    row()
        .key("wiki-pages")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(
            col()
                .key("wiki-list-col")
                .w(list_w)
                .h_full()
                .min_h(0.0)
                .children(search)
                .children(scan.map(|scan| above(vec![scan])))
                .child(list),
        )
        .child(el().w(0.5).h_full().fill(p.border).a11y_hidden())
        .child(col().key("wiki-page-col").grow(1.0).flex_basis(0.0).min_w(0.0).h_full().min_h(0.0).child(page))
}

/// The scan's line and the filter, over a notice or a list.
fn above(lead: Vec<El>) -> El {
    if lead.is_empty() {
        return col();
    }
    col().w_full().px(GUTTER).pt(8.0).pb(8.0).gap(8.0).children(lead)
}

/// Whether the Proposals tab lists the pending or the decided ones.
fn filters(p: &Pal, filter: Filter) -> El {
    let words = [t!("wiki.proposal.filter.pending"), t!("wiki.proposal.filter.decided")];
    let pick = |s: &mut App, i: usize, tx: &mut Tx| super::set_filter(s, if i == 1 { Filter::Decided } else { Filter::Pending }, tx);
    choice(p, t!("wiki.tab.proposals"), ["wiki-filter-pending", "wiki-filter-decided"], words, usize::from(filter == Filter::Decided), pick)
        .key("wiki-filter")
}

/// One of two, as pills 28 tall that take a finger 44 tall: lighter than the tabs they show under.
fn choice(
    p: &Pal,
    label: &str,
    keys: [&'static str; 2],
    words: [&str; 2],
    picked: usize,
    pick: impl Fn(&mut App, usize, &mut Tx) + Copy + 'static,
) -> El {
    row().role("tablist").label(label.to_owned()).focus_group().children(keys.into_iter().zip(words).enumerate().map(|(i, (key, words))| {
        let on = i == picked;
        let pill = row()
            .h(28.0)
            .px(12.0)
            .center_y()
            .radius(6.0)
            .fill(if on { p.layer2 } else { Color::TRANSPARENT })
            .child(text(words.to_owned()).font(CHOICE).color(if on { p.text } else { p.muted }).group_color(p.text));
        row()
            .key(key)
            .role("tab")
            .label(words.to_owned())
            .focusable(true)
            .focus_selected(on)
            .focus_inset(p)
            .radius(8.0)
            .h(TOUCH)
            .pr(4.0)
            .center_y()
            .hover_group()
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut App, tx: &mut Tx| pick(s, i, tx))
            .child(pill)
    }))
}

/// Pages and Proposals, in the page's bar or in a row of their own under it.
fn tabs(st: &State, p: &Pal, in_bar: bool) -> El {
    let items = [
        compact::Tab { key: "wiki-tab-pages".to_owned(), label: t!("wiki.tab.pages"), count: None },
        compact::Tab { key: "wiki-tab-proposals".to_owned(), label: t!("wiki.tab.proposals"), count: (!st.pending.is_empty()).then_some(st.pending.len()) },
    ];
    let picked = Some(usize::from(st.tab == Tab::Proposals));
    let pick = |s: &mut App, i: usize, tx: &mut Tx| super::set_tab(s, if i == 1 { Tab::Proposals } else { Tab::Pages }, tx);
    if in_bar {
        return compact::bar_tabs(p, "wiki-tabs", t!("wiki.title"), &items, &[], picked, pick);
    }
    compact::tabs(p, "wiki-tabs", t!("wiki.title"), &items, picked, pick)
}

/// What is wanted now and then: another scan, and the deleted pages. Not shown with neither.
fn list_menu(s: &App, p: &Pal) -> Option<El> {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let scan = st.fetch == Fetch::Loaded && super::proactive(s) && !st.pages.is_empty() && !super::scanning(st);
    let deleted = deleted_count(st);
    if offered_projects(s).is_empty() || (!scan && deleted == 0) {
        return None;
    }
    Some(more(s, p, LIST_MENU, move || {
        let scan = scan.then(|| Item::new("scan", t!("wiki.scan.again")).icon(&ic::MAGNIFYING_GLASS));
        let deleted = (deleted > 0).then(|| Item::new("deleted", format!("{} {deleted}", t!("wiki.deleted.title"))).icon(&ic::OUTLINE_TRASH));
        Menu::new(t!("common.moreOptions")).items(scan.into_iter().chain(deleted))
    }))
}

/// A bar's menu button, opening `menu` under its end.
fn more(s: &App, p: &Pal, anchor: &'static str, menu: impl Fn() -> Menu + 'static) -> El {
    compact::icon_button(p, anchor, &ic::OUTLINE_DOTS, t!("common.moreOptions"), |_, _| {})
        .expanded(s.popup().open_at(anchor))
        .menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
            popup::open(s, menu().align(Align::End).gap(4.0), anchor, tx, |s: &mut App, picked, tx| match picked {
                Some("scan") => super::start_scan(s, tx),
                Some("deleted") => super::open_deleted(s, tx),
                Some("history") => super::open_history(s, tx),
                Some("delete") => super::ask_delete(s, tx),
                _ => {}
            });
        })
}

// What opens from it ----------------------------------------------------------------------------

fn page(s: &App, p: &Pal, inner: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let open = super::page::open_page(st);
    let mut bar = vec![back(p), compact::title(p, "wiki-title", t!("wiki.title"), false)];
    bar.extend(open.into_iter().flat_map(|page| page_actions(s, p, page)));
    col().child(compact::page_bar(s, "wiki-bar", p, bar)).child(match open {
        Some(page) => scroll(p, "wiki-page-scroll", inset(super::page::phone_body(s, p, page, inner))),
        None => super::page::absent(st, p),
    })
}

/// Edit, and a menu with the rest. A page being deleted takes no other action.
fn page_actions(s: &App, p: &Pal, page: &WikiPage) -> Vec<El> {
    if super::page::busy(s.kernel.slots.get(&WIKI_STATE), page) {
        return Vec::new();
    }
    vec![compact::icon_button(p, "wiki-page-edit", &ic::EDIT, t!("wiki.page.edit"), super::start_edit), page_menu(s, p, page)]
}

fn page_menu(s: &App, p: &Pal, page: &WikiPage) -> El {
    // The first version has none before it.
    let versions = page.info.version > 1;
    more(s, p, PAGE_MENU, move || {
        let menu = Menu::new(t!("common.moreOptions"));
        let menu = if versions { menu.item(Item::new("history", t!("wiki.history.title")).icon(&ic::OUTLINE_UNDO)).separator() } else { menu };
        menu.item(Item::new("delete", t!("wiki.page.delete")).icon(&ic::OUTLINE_TRASH).danger(true))
    })
}

fn editor(s: &App, p: &Pal, inner: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let [cancel, save] = super::editor::actions(p, st, Size::Touch);
    let mut bar = vec![compact::title(p, "wiki-title", super::editor::heading(st.mode), true)];
    // On its side a phone has no height for a foot.
    let flat = compact::shape(s) == Shape::Flat;
    let foot = if flat {
        bar.push(row().pr(8.0).gap(8.0).center_y().child(cancel).child(save));
        None
    } else {
        Some(compact::foot("wiki-foot", p, vec![cancel, save.grow(1.0)]))
    };
    col()
        .child(compact::page_bar(s, "wiki-bar", p, bar))
        .child(scroll(p, "wiki-edit-scroll", inset(super::editor::phone_body(s, p, inner))))
        .children(st.form.error.as_ref().map(|error| super::editor::refusal(p, error, st.mode == Mode::Edit, flat)))
        .children(foot)
}

fn versions(s: &App, p: &Pal, inner: f32) -> El {
    let st = s.kernel.slots.get(&WIKI_STATE);
    let deleted = st.mode == Mode::Deleted;
    let (heading, list) = if deleted { (t!("wiki.deleted.title"), &st.deleted) } else { (t!("wiki.history.title"), &st.versions) };
    col()
        .child(compact::page_bar(s, "wiki-bar", p, vec![back(p), compact::title(p, "wiki-title", heading, false)]))
        .child(scroll(p, "wiki-history-scroll", inset(super::history::body(s, p, list, deleted, inner, Size::Touch))))
}
