//! The wiki page: a header with the project, search and New page, the Pages and Proposals tabs,
//! and the notes shown when there is no project or nothing to read.

use opencode_feature_projects::offered_projects;
use opencode_i18n::t;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::button;
use rune::{Align, Color, Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Loader, SegmentedControl, TextInput};
use rune_theme_opencode::icons as ic;

use opencode_ui::focus::FocusExt as _;

use crate::App;
use crate::surfaces::compact;

use super::source::Fetch;
use super::{Filter, Mode, State, Tab, Versions, WIKI_STATE};

const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0).tracking(-0.04);
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);
const EMPTY_TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(20.0).tracking(-0.04);
const EMPTY_DESC: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);

pub(super) fn rule(p: &Pal) -> El {
    el().w_full().h(0.5).fill(p.border).a11y_hidden()
}

/// How big the wiki's controls are: small in a wide window, a finger's size on a phone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Size {
    Small,
    Touch,
}

impl Size {
    pub(super) fn build(self, p: &Pal, button: Button) -> El {
        match self {
            Size::Small => button.control_size(ControlSize::Small).build(&kit(p)),
            Size::Touch => button.build(&kit(p)).h(compact::TOUCH),
        }
    }

    pub(super) fn field(self, input: TextInput) -> TextInput {
        match self {
            Size::Small => input,
            Size::Touch => input.height(compact::TOUCH),
        }
    }
}

/// How many deleted pages the project has, as far as it was read.
pub(super) fn deleted_count(st: &State) -> usize {
    match &st.deleted {
        Versions::Loaded(list) => list.len(),
        _ => 0,
    }
}

pub fn page(s: &App, p: &Pal, panel_sz: [f32; 2]) -> El {
    if compact::on(s) {
        return super::phone::view(s, p, panel_sz[0]);
    }
    let st = s.kernel.slots.get(&WIKI_STATE);
    let mut out = col().key("wiki-panel").w_full().h_full().min_h(0.0).child(header(s, p)).child(rule(p));
    if offered_projects(s).is_empty() {
        return out.child(notice(p, Notice::NoProject));
    }
    let mut bar = tabs(p, st.tab, st.pending.len(), st.filter, deleted_count(st), st.mode == Mode::Deleted);
    let scans = st.fetch == Fetch::Loaded && super::proactive(s);
    if scans && !st.pages.is_empty() && !super::scanning(st) {
        bar = bar.child(super::scan::menu(s, p));
    }
    out = out.child(bar);
    if scans && let Some(line) = super::scan::line(s, p, Size::Small) {
        out = out.child(line);
    }
    out = out.child(rule(p));
    let body = match (&st.fetch, st.tab) {
        (Fetch::Unsupported, _) => notice(p, Notice::Unsupported),
        (Fetch::Failed(_), _) => notice(p, Notice::Failed),
        (Fetch::Idle | Fetch::Pending, _) => notice(p, Notice::Loading),
        (Fetch::Loaded, Tab::Pages) => super::page::view(s, p, panel_sz[0]),
        (Fetch::Loaded, Tab::Proposals) => super::proposals::view(s, p, panel_sz[0]),
    };
    out.child(body)
}

fn header(s: &App, p: &Pal) -> El {
    let k = &kit(p);
    let st = s.kernel.slots.get(&WIKI_STATE);
    let has_project = !offered_projects(s).is_empty();
    // An empty wiki's first step is the scan, so its button is the one that stands out.
    let scan_first = has_project && st.fetch == Fetch::Loaded && st.pages.is_empty() && st.mode.reads() && super::proactive(s);
    let new = button(t!("wiki.new"), if scan_first { ButtonVariant::Neutral } else { ButtonVariant::Contrast })
        .control_size(ControlSize::Small)
        .icon(&ic::PLUS)
        .disabled(!has_project)
        .on_press(super::open_new)
        .build(k)
        .key("wiki-new")
        .help(if has_project { t!("wiki.new") } else { t!("wiki.noProject") })
        .cursor(if has_project { Cursor::Pointer } else { Cursor::NotAllowed })
        .no_window_drag();
    let mut bar = row()
        .key("wiki-header")
        .w_full()
        .h(64.0)
        .pl(16.0)
        .pr(12.0)
        .gap(8.0)
        .center_y()
        .window_drag()
        .child(crate::view::sidebar::collapsed_slot(s))
        .child(text(t!("wiki.title")).key("wiki-title").role("heading").level(1).font(TITLE).color(p.text));
    if has_project {
        bar = bar.child(project_menu(s, p));
    }
    bar = bar.child(spacer());
    if has_project {
        bar = bar.child(search(st, p, Some(240.0), 28.0).no_window_drag());
    }
    bar.child(new)
}

/// The search field, as wide as `width` or as its row.
pub(super) fn search(st: &State, p: &Pal, width: Option<f32>, height: f32) -> El {
    let mut search = TextInput::new(&st.query)
        .placeholder(t!("wiki.search"))
        .label(t!("wiki.search"))
        .leading_icon(&ic::MAGNIFYING_GLASS)
        .spellcheck(false)
        .width(width)
        .height(height)
        .plain()
        .selection_style(p.field_selection);
    if !st.query.text.is_empty() {
        search = search.clear_button().on_action(super::clear_search);
    }
    search
        .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&WIKI_STATE).query)
        .on_change(|s: &mut App, tx: &mut Tx| {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.tab = Tab::Pages;
            tx.instant();
        })
        .build(&kit(p))
        .key("wiki-search")
        .radius(6.0)
        .fill(if st.query.text.is_empty() { Color::TRANSPARENT } else { p.hover })
        .border(0.5, p.border)
}

/// The project whose wiki shows, as a menu of the projects.
pub(super) fn project_menu(s: &App, p: &Pal) -> El {
    let anchor = "wiki-project";
    let open = s.popup().open_at(anchor);
    let current = super::project_id(s);
    let name = offered_projects(s).iter().find(|project| Some(project.id) == current.as_deref()).map_or_else(String::new, |project| project.name.to_owned());
    row()
        .key(anchor)
        .role("button")
        .label(format!("{}: {name}", t!("wiki.project")))
        .help(t!("wiki.project"))
        .expanded(open)
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .focus_default(p)
        .fill(if open { p.pressed } else { Color::TRANSPARENT })
        .hover(if open { p.pressed } else { p.layer2 })
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .no_window_drag()
        .shrink()
        .min_w(0.0)
        .menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
            let current = super::project_id(s).unwrap_or_default();
            let menu = offered_projects(s).into_iter().fold(Menu::new(t!("wiki.project")).align(Align::Start).gap(4.0), |menu, project| {
                menu.item(Item::new(project.id.to_owned(), project.name.to_owned()).checked(project.id == current))
            });
            popup::open(s, menu, anchor, tx, |s: &mut App, picked, tx| {
                if let Some(id) = picked {
                    super::pick_project(s, id.to_owned(), tx);
                }
            });
        })
        .child(icon(&ic::FOLDER, 14.0).color(p.icon_muted))
        .child(text(name).font(CTRL).color(p.text).truncate().shrink().min_w(0.0))
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}

fn tabs(p: &Pal, tab: Tab, pending: usize, filter: Filter, deleted: usize, showing_deleted: bool) -> El {
    let k = &kit(p);
    let proposals = if pending > 0 { format!("{} {pending}", t!("wiki.tab.proposals")) } else { t!("wiki.tab.proposals").to_owned() };
    let labels = [t!("wiki.tab.pages"), proposals.as_str()];
    let control = SegmentedControl::new(&labels, Some(usize::from(tab == Tab::Proposals)))
        .segment_key(0, "wiki-tab-pages")
        .segment_key(1, "wiki-tab-proposals")
        .label(t!("wiki.title"))
        .fit()
        .on_pick(|s: &mut App, i: usize, tx: &mut Tx| super::set_tab(s, if i == 1 { Tab::Proposals } else { Tab::Pages }, tx))
        .build(k)
        .key("wiki-tabs")
        .cursor(Cursor::Pointer);
    let mut bar = row().key("wiki-tabs-row").w_full().px(16.0).py(10.0).gap(8.0).center_y().child(control).child(spacer());
    if tab == Tab::Pages && deleted > 0 && !showing_deleted {
        bar = bar.child(
            button(format!("{} {deleted}", t!("wiki.deleted.title")), ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .icon(&ic::OUTLINE_TRASH)
                .on_press(super::open_deleted)
                .build(k)
                .key("wiki-deleted-open")
                .cursor(Cursor::Pointer),
        );
    }
    if tab == Tab::Proposals {
        let words = [t!("wiki.proposal.filter.pending"), t!("wiki.proposal.filter.decided")];
        bar = bar.child(
            SegmentedControl::new(&words, Some(usize::from(filter == Filter::Decided)))
                .segment_key(0, "wiki-filter-pending")
                .segment_key(1, "wiki-filter-decided")
                .label(t!("wiki.tab.proposals"))
                .fit()
                .on_pick(|s: &mut App, i: usize, tx: &mut Tx| super::set_filter(s, if i == 1 { Filter::Decided } else { Filter::Pending }, tx))
                .build(k)
                .key("wiki-filter")
                .cursor(Cursor::Pointer),
        );
    }
    bar
}

pub(super) enum Notice {
    NoProject,
    Loading,
    Unsupported,
    Failed,
    /// The project has no page yet.
    Empty,
    /// The same, on a server that can scan the project; `running` once it does.
    Scannable { running: bool },
    /// Nothing waits for a decision.
    NoProposals,
    NoDecided,
}

pub(super) fn notice(p: &Pal, notice: Notice) -> El {
    let scan = matches!(notice, Notice::Scannable { running: false }).then(|| super::scan::start_button(p, Size::Small).mt(8.0));
    note(p, notice, scan)
}

/// A notice with `action` under its words, if the page doesn't keep it elsewhere.
pub(super) fn note(p: &Pal, notice: Notice, action: Option<El>) -> El {
    let (heading, description) = match notice {
        Notice::NoProject => (t!("wiki.noProject.title"), Some(t!("wiki.noProject"))),
        Notice::Loading => (t!("wiki.loading"), None),
        Notice::Unsupported => (t!("wiki.unsupported"), None),
        Notice::Failed => (t!("wiki.loadFailed"), None),
        Notice::Empty => (t!("wiki.empty.title"), Some(t!("wiki.empty.description"))),
        Notice::Scannable { running: false } => (t!("wiki.empty.title"), Some(t!("wiki.scan.description"))),
        Notice::Scannable { running: true } => (t!("wiki.empty.title"), Some(t!("wiki.scan.runningDescription"))),
        Notice::NoProposals => (t!("wiki.proposal.empty"), Some(t!("wiki.proposal.emptyDescription"))),
        Notice::NoDecided => (t!("wiki.proposal.emptyDecided"), None),
    };
    let glyph = match notice {
        Notice::Loading => Loader::new().size(16.0).build(&kit(p)),
        _ => icon(&super::WIKI, 16.0).color(p.icon_muted),
    };
    let mut copy = col()
        .w_full()
        .gap(4.0)
        .items_center()
        .child(text(heading).role("heading").level(2).font(EMPTY_TITLE).color(p.text).align(Align::Center).wrap());
    if let Some(description) = description {
        copy = copy.child(text(description).font(EMPTY_DESC).color(p.muted).align(Align::Center).wrap());
    }
    let body = col().w_full().max_w(440.0).px(24.0).gap(8.0).items_center().child(glyph).child(copy).children(action);
    col().key("wiki-empty").w_full().grow(1.0).shrink().min_h(0.0).center().child(body)
}
