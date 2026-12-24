//! Project wiki: durable pages about a project (architecture, invariants, commands, pitfalls)
//! that agents search and read through tools, never injected into a prompt (the fork's
//! `/api/experimental/wiki`). Agents propose changes; the person, or Jev, accepts or rejects
//! them on the Proposals tab. Pages the person writes here apply directly.

#![forbid(unsafe_code)]

mod dialog;
mod editor;
mod history;
mod page;
mod phone;
mod proposals;
mod scan;
pub mod screen;
pub mod source;
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub(super) mod story;
pub mod view;

use std::cell::Cell;
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use opencode_feature_projects::{offered_projects, registered_with};
use opencode_kernel::{CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::{WikiPage, WikiPageSummary, WikiProposal, WikiScan, WikiScanState, WikiSearchHit, WikiVersion};
use opencode_kit::servers::ServerKey;
use rune::{TextEdit, Tx};

use crate::surfaces::compact;
use crate::{App, Route};

use source::{BgResult, Fetch};

/// The sidebar's Wiki glyph: a document.
pub use rune_theme_opencode::icons::FILE_DOCUMENT as WIKI;

pub const DELETE_OVERLAY_ID: &str = "wiki.delete";
/// The longest summary the server takes.
pub const SUMMARY_MAX: usize = 240;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Pages,
    Proposals,
}

/// What the Pages tab shows. A wide window keeps the list beside all of them; a phone shows one
/// at a time, so it also tells the list from a page the person opened.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    /// The list, no page opened from it. A wide window shows [`State::selected`] beside it, a page
    /// it picks by itself when there is none; a phone shows the list alone.
    #[default]
    List,
    /// The selected page, which the person opened.
    Page,
    Edit,
    New,
    /// The selected page's earlier versions.
    History,
    /// The project's deleted pages.
    Deleted,
}

/// What moves the Pages tab from one [`Mode`] to another.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    /// A page or a search hit was picked.
    Picked,
    EditPressed,
    NewPressed,
    HistoryPressed,
    DeletedPressed,
    /// Back, or the editor's Cancel.
    Left,
    /// The server answered the open screen's save or restore with the page.
    Stored,
    /// The Pages tab was picked on a phone, where it stands for the list.
    TabPicked,
    /// The page was deleted, or the lists are another project's.
    Dropped,
}

impl Mode {
    pub fn step(self, event: Event) -> Mode {
        match (self, event) {
            (_, Event::Picked | Event::Stored) => Mode::Page,
            (_, Event::EditPressed) => Mode::Edit,
            (_, Event::NewPressed) => Mode::New,
            (_, Event::HistoryPressed) => Mode::History,
            (_, Event::DeletedPressed) => Mode::Deleted,
            (Mode::Edit | Mode::History, Event::Left) => Mode::Page,
            // The way back to unsaved text, left open by a window that was wide.
            (Mode::Edit | Mode::New, Event::TabPicked) => self,
            (_, Event::Left | Event::TabPicked | Event::Dropped) => Mode::List,
        }
    }

    /// Whether the selected page itself shows, rather than an editor or a list of versions.
    pub fn reads(self) -> bool {
        matches!(self, Mode::List | Mode::Page)
    }
}

/// Whether the server keeps the wiki up to date by itself (its `wiki_proactive` flag).
pub(in crate::surfaces) fn proactive(s: &App) -> bool {
    crate::session::meta::flags::server_flag_state(s, crate::servers::runtime::active(s), "wiki_proactive") == Some(true)
}

/// Where a list of versions stands.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Versions {
    /// To be read by the next poll that needs it.
    #[default]
    Unread,
    Loading,
    Loaded(Vec<WikiVersion>),
    Failed,
}

/// Which proposals the Proposals tab lists.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Filter {
    #[default]
    Pending,
    Decided,
}

/// The page and proposal editors' fields.
#[derive(Default)]
pub struct Form {
    pub title: TextEdit,
    pub slug: TextEdit,
    pub summary: TextEdit,
    pub content: TextEdit,
    pub preview: bool,
    pub saving: bool,
    /// The server's refusal of the last save (a stale version, a taken slug).
    pub error: Option<String>,
    /// The version the edit started from, sent back as `baseVersion`.
    pub base_version: u64,
    /// The slug the edit is for.
    pub slug_of: String,
}

pub struct State {
    /// The project the wiki shows, by id; the last one picked.
    pub project: Option<String>,
    /// The server the lists were read from, so a switch starts over.
    pub server: Option<ServerKey>,
    pub tab: Tab,
    pub fetch: Fetch,
    pub pages: Vec<WikiPageSummary>,
    /// The selected page's slug, and the page once read.
    pub selected: Option<String>,
    pub page: Option<WikiPage>,
    pub page_loading: bool,
    /// The selected page could not be read (deleted elsewhere, say).
    pub page_missing: bool,
    /// Refill the editor from the next page read (after a version conflict).
    pub reload_editor: bool,
    pub mode: Mode,
    /// How far down the list or the hits stood when a phone left them.
    pub list_at: f32,
    pub form: Form,
    pub query: TextEdit,
    /// The query the hits answer, and the hits.
    pub searched: String,
    pub hits: Vec<WikiSearchHit>,
    pub searching: bool,
    pub filter: Filter,
    pub pending: Vec<WikiProposal>,
    pub decided: Option<Vec<WikiProposal>>,
    pub decided_loading: bool,
    pub expanded: Vec<String>,
    /// Pages as they stand now, by slug, for the update previews.
    pub currents: HashMap<String, Option<WikiPage>>,
    /// The selected page's earlier versions, read when the history opens.
    pub versions: Versions,
    /// The last version of each deleted page.
    pub deleted: Versions,
    /// Proposal and version ids and page slugs with an action in flight.
    pub busy: Vec<String>,
    /// The project's last scan, read with the lists.
    pub scan: Option<WikiScan>,
    /// A request to start a scan is in flight.
    pub scan_starting: bool,
    /// The ended scan (its session) whose outcome the person closed.
    pub scan_closed: Option<String>,
    /// The page waiting for the person to confirm its deletion: slug and title.
    pub confirm_delete: Option<(String, String)>,
    pub list_pending: bool,
    pub results: Arc<Mutex<Vec<BgResult>>>,
    pub has_results: Arc<AtomicBool>,
    pub next_poll: Cell<f64>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            project: None,
            server: None,
            tab: Tab::Pages,
            fetch: Fetch::Idle,
            pages: Vec::new(),
            selected: None,
            page: None,
            page_loading: false,
            page_missing: false,
            reload_editor: false,
            mode: Mode::List,
            list_at: 0.0,
            form: Form::default(),
            query: TextEdit::default(),
            searched: String::new(),
            hits: Vec::new(),
            searching: false,
            filter: Filter::Pending,
            pending: Vec::new(),
            decided: None,
            decided_loading: false,
            expanded: Vec::new(),
            currents: HashMap::new(),
            versions: Versions::Unread,
            deleted: Versions::Unread,
            busy: Vec::new(),
            scan: None,
            scan_starting: false,
            scan_closed: None,
            confirm_delete: None,
            list_pending: false,
            results: Arc::new(Mutex::new(Vec::new())),
            has_results: Arc::new(AtomicBool::new(false)),
            next_poll: Cell::new(0.0),
        }
    }
}

impl State {
    /// Forgets everything read for the current project, so the next poll reads it again.
    fn forget(&mut self) {
        self.fetch = Fetch::Idle;
        self.pages.clear();
        self.selected = None;
        self.page = None;
        self.page_loading = false;
        self.page_missing = false;
        self.mode = self.mode.step(Event::Dropped);
        self.list_at = 0.0;
        self.hits.clear();
        self.searched.clear();
        self.pending.clear();
        self.scan = None;
        self.scan_starting = false;
        self.decided = None;
        self.expanded.clear();
        self.currents.clear();
        self.versions = Versions::Unread;
        self.deleted = Versions::Unread;
        self.next_poll.set(0.0);
    }

    /// Selects page `slug`; one that could not be read is read again.
    fn pick(&mut self, slug: &str) {
        if self.selected.as_deref() != Some(slug) || self.page_missing {
            self.selected = Some(slug.to_owned());
            self.page = None;
            self.page_missing = false;
        }
    }
}

pub(crate) static WIKI_STATE: Slot<State> = Slot::new();

fn state(s: &mut App) -> &mut State {
    s.kernel.slots.get_mut(&WIKI_STATE)
}

/// Opens the wiki, or returns to the prior tab (or Home) when it is already open.
pub fn toggle(s: &mut App, tx: &mut Tx) {
    s.close_settings();
    if *s.route == Route::Wiki {
        if let Some(uid) = s.gestures.home_return_tab.take()
            && s.tabs.iter().any(|tab| tab.uid() == uid && s.tab_visible(tab))
        {
            s.select_tab(&uid, tx);
            return;
        }
        s.go_home(tx);
        return;
    }
    if let Some(cur) = s.current_tab() {
        *s.gestures.home_return_tab = Some(cur);
    }
    *s.route = Route::Wiki;
    s.kernel.slots.untracked(&WIKI_STATE).next_poll.set(0.0);
    tx.instant();
}

/// The project the wiki shows: the one picked before while it is still offered, else the last used.
/// A wiki covers all the repositories of a registered project, so one of them stands for it.
pub fn project_id(s: &App) -> Option<String> {
    let offered = offered_projects(s);
    let find = |id: &str| {
        let id = registered_with(s, id).map_or(id, |r| &r.id);
        offered.iter().find(|p| p.id == id)
    };
    let st = s.kernel.slots.get(&WIKI_STATE);
    // An address may name the project before the server's register is read.
    if s.project_state.registered.is_none()
        && let Some(id) = st.project.as_ref().filter(|id| id.starts_with("rpj_"))
        && st.server.as_ref().is_some_and(|key| crate::servers::runtime::same_peer_key(key, crate::servers::runtime::active(s)))
    {
        return Some(id.clone());
    }
    let picked = st.project.as_deref().and_then(find);
    let project = picked.or_else(|| s.last_used_project().and_then(|p| find(&p.id))).or(offered.first())?;
    Some(project.id.to_owned())
}

pub fn pick_project(s: &mut App, id: String, tx: &mut Tx) {
    let st = state(s);
    if st.project.as_deref() != Some(id.as_str()) {
        st.project = Some(id);
        st.forget();
    }
    tx.instant();
}

pub fn set_tab(s: &mut App, tab: Tab, tx: &mut Tx) {
    let phone = compact::on(s);
    let st = state(s);
    st.tab = tab;
    if phone && tab == Tab::Pages {
        st.mode = st.mode.step(Event::TabPicked);
    }
    tx.instant();
}

pub fn set_filter(s: &mut App, filter: Filter, tx: &mut Tx) {
    let st = state(s);
    st.filter = filter;
    if filter == Filter::Decided {
        st.decided = None;
    }
    tx.instant();
}

// Pages ---------------------------------------------------------------------------------------

/// A phone's list gives way to what opens from it: keeps its place for [`return_to_list`].
fn leave_list(s: &App, tx: &mut Tx) {
    let st = s.kernel.slots.get(&WIKI_STATE);
    if !compact::on(s) || st.mode != Mode::List {
        return;
    }
    tx.read_scroll_offset(page::list_key(st), |s: &mut App, pos, _| {
        if let Some(pos) = pos {
            state(s).list_at = pos.offset[1];
        }
    });
}

/// Puts a phone's list back where [`leave_list`] left it.
fn return_to_list(s: &App, tx: &mut Tx) {
    let st = s.kernel.slots.get(&WIKI_STATE);
    if compact::on(s) && st.mode == Mode::List {
        tx.scroll_to_y(page::list_key(st), st.list_at);
    }
}

/// Leaves the page, the editor, the earlier versions or the deleted pages for what they opened from.
pub fn leave(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    // With the text goes a save still on its way: it is no longer this screen's.
    if matches!(st.mode, Mode::Edit | Mode::New) {
        st.form = Form::default();
    }
    st.mode = st.mode.step(Event::Left);
    return_to_list(s, tx);
    tx.instant();
}

pub fn select(s: &mut App, slug: &str, tx: &mut Tx) {
    leave_list(s, tx);
    let st = state(s);
    st.tab = Tab::Pages;
    st.mode = st.mode.step(Event::Picked);
    st.pick(slug);
    tx.instant();
}

pub fn open_new(s: &mut App, tx: &mut Tx) {
    leave_list(s, tx);
    let st = state(s);
    st.tab = Tab::Pages;
    st.mode = st.mode.step(Event::NewPressed);
    st.form = Form { title: TextEdit::default(), ..Form::default() };
    st.form.title.focused = true;
    tx.focus("wiki-form-title", false);
}

pub fn start_edit(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    let Some(page) = st.page.clone() else { return };
    st.mode = st.mode.step(Event::EditPressed);
    st.form = Form {
        title: TextEdit::new(&page.info.title),
        summary: TextEdit::new(&page.info.summary),
        content: TextEdit::new(&page.content),
        base_version: page.info.version,
        slug_of: page.info.slug.clone(),
        ..Form::default()
    };
    // On a phone the keyboard would cover the form before the person picked a field.
    if compact::on(s) {
        return tx.instant();
    }
    state(s).form.content.focused = true;
    tx.focus("wiki-form-content", false);
}

/// Whether the form can be saved: a title, a summary within the limit, and nothing in flight.
pub fn can_save(form: &Form) -> bool {
    !form.saving && !form.title.text.trim().is_empty() && form.summary.text.trim().chars().count() <= SUMMARY_MAX
}

pub fn save(s: &mut App, tx: &mut Tx) {
    let Some(project) = project_id(s) else { return };
    let st = state(s);
    if !can_save(&st.form) {
        return;
    }
    let mode = st.mode;
    st.form.saving = true;
    st.form.error = None;
    let form = &st.form;
    // A phone's summary field takes a pasted line break; the summary is one line.
    let (title, summary, content) = (form.title.text.trim().to_owned(), form.summary.text.lines().map(str::trim).collect::<Vec<_>>().join(" ").trim().to_owned(), form.content.text.clone());
    match mode {
        Mode::New => {
            let slug = form.slug.text.trim().to_owned();
            source::create(s, project, slug, title, summary, content, tx);
        }
        Mode::Edit => {
            let (slug, base) = (form.slug_of.clone(), form.base_version);
            let edit = opencode_kit::model::WikiPageEdit { title: Some(title), summary: Some(summary), content: Some(content) };
            source::update(s, project, slug, edit, base, tx);
        }
        Mode::List | Mode::Page | Mode::History | Mode::Deleted => {}
    }
}

/// After a version conflict: reads the page again and puts its latest text in the editor.
pub fn reload_conflict(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    st.form.error = None;
    st.reload_editor = true;
    st.page = None;
    st.page_loading = false;
    tx.instant();
}

pub fn set_preview(s: &mut App, preview: bool, tx: &mut Tx) {
    let st = state(s);
    st.form.preview = preview;
    if !preview {
        st.form.content.focused = true;
        tx.focus("wiki-form-content", false);
    }
    tx.instant();
}

pub fn open_history(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    st.mode = st.mode.step(Event::HistoryPressed);
    st.versions = Versions::Unread;
    tx.instant();
}

pub fn open_deleted(s: &mut App, tx: &mut Tx) {
    leave_list(s, tx);
    let st = state(s);
    st.tab = Tab::Pages;
    st.mode = st.mode.step(Event::DeletedPressed);
    tx.instant();
}

pub fn restore(s: &mut App, version: &str, tx: &mut Tx) {
    let Some(project) = project_id(s) else { return };
    source::restore(s, project, version.to_owned(), tx);
}

pub fn ask_delete(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    let Some(page) = &st.page else { return };
    st.confirm_delete = Some((page.info.slug.clone(), page.info.title.clone()));
    tx.instant();
    opencode_kernel::AppOverlays::on_overlay_opened(s, DELETE_OVERLAY_ID, None);
}

pub fn cancel_delete(s: &mut App, tx: &mut Tx) {
    if state(s).confirm_delete.take().is_none() {
        return;
    }
    opencode_kernel::AppOverlays::on_overlay_closed(s, DELETE_OVERLAY_ID);
    tx.animated();
}

pub fn confirm_delete(s: &mut App, tx: &mut Tx) {
    let Some((slug, _)) = state(s).confirm_delete.take() else { return };
    opencode_kernel::AppOverlays::on_overlay_closed(s, DELETE_OVERLAY_ID);
    let Some(project) = project_id(s) else { return };
    let st = state(s);
    if st.selected.as_deref() == Some(slug.as_str()) {
        st.selected = None;
        st.page = None;
        st.mode = st.mode.step(Event::Dropped);
        return_to_list(s, tx);
    }
    let st = state(s);
    st.pages.retain(|p| p.slug != slug);
    source::delete(s, project, slug, tx);
}

pub fn clear_search(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    st.query.replace_text("");
    st.query.focused = true;
    st.hits.clear();
    st.searched.clear();
    tx.instant();
}

// Scan ----------------------------------------------------------------------------------------

/// Whether a scan is under way, or about to be.
pub fn scanning(st: &State) -> bool {
    st.scan_starting || st.scan.as_ref().is_some_and(|scan| scan.state == WikiScanState::Running)
}

pub fn start_scan(s: &mut App, tx: &mut Tx) {
    let Some(project) = project_id(s) else { return };
    if scanning(state(s)) {
        return;
    }
    source::start_scan(s, project, tx);
}

/// Hides the outcome of the last scan.
pub fn close_scan(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    st.scan_closed = st.scan.as_ref().map(|scan| scan.session_id.clone());
    tx.instant();
}

// Proposals -----------------------------------------------------------------------------------

pub fn toggle_expanded(s: &mut App, id: &str, tx: &mut Tx) {
    let st = state(s);
    if let Some(i) = st.expanded.iter().position(|e| e == id) {
        st.expanded.remove(i);
    } else {
        st.expanded.push(id.to_owned());
    }
    tx.instant();
}

pub fn accept(s: &mut App, id: &str, tx: &mut Tx) {
    let Some(project) = project_id(s) else { return };
    source::decide(s, project, id.to_owned(), true, tx);
}

pub fn reject(s: &mut App, id: &str, tx: &mut Tx) {
    let Some(project) = project_id(s) else { return };
    source::decide(s, project, id.to_owned(), false, tx);
}

pub fn open_session(s: &mut App, session_id: &str, tx: &mut Tx) {
    s.open(session_id, tx);
}

pub struct WikiFeature;

impl Feature<App> for WikiFeature {
    fn id(&self) -> &'static str {
        "feature.wiki"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&WIKI_STATE);
        builder.add_command(
            CommandEntry::<App>::from_key("wiki.open", opencode_i18n::key!("wiki.title"), crate::commands::order::WIKI, toggle)
                .section("view"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(DELETE_OVERLAY_ID)
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    dialog::view(s, p, cx)
                })
                .with_dismiss(|s, tx| {
                    cancel_delete(s, tx);
                }),
        );
        builder.schedule(crate::tick::stage::REACT_SHELL, "wiki.poll", source::poll);
    }
}
