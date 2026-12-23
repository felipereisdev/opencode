//! Project wiki: durable pages about a project (architecture, invariants, commands, pitfalls)
//! that agents search and read through tools, never injected into a prompt (the fork's
//! `/api/experimental/wiki`). Agents propose changes; the person, or Jev, accepts or rejects
//! them on the Proposals tab. Pages the person writes here apply directly.

#![forbid(unsafe_code)]

mod dialog;
mod editor;
mod history;
mod page;
mod proposals;
mod scan;
pub mod source;
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub(super) mod story;
pub mod view;

use std::cell::Cell;
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use opencode_kernel::{CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::{WikiPage, WikiPageSummary, WikiProposal, WikiScan, WikiScanState, WikiSearchHit, WikiVersion};
use opencode_kit::servers::ServerKey;
use rune::{TextEdit, Tx};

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

/// What the Pages tab's right side shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    #[default]
    View,
    Edit,
    New,
    /// The selected page's earlier versions.
    History,
    /// The project's deleted pages.
    Deleted,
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
            mode: Mode::View,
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
        self.mode = Mode::View;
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

/// The project the wiki shows: the one picked before while it is still open, else the last used.
pub fn project_id(s: &App) -> Option<String> {
    let picked = s.kernel.slots.get(&WIKI_STATE).project.as_ref();
    if let Some(id) = picked.filter(|id| s.projects.iter().any(|p| &p.id == *id)) {
        return Some(id.clone());
    }
    s.last_used_project().or_else(|| s.projects.first()).map(|p| p.id.clone())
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
    state(s).tab = tab;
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

pub fn select(s: &mut App, slug: &str, tx: &mut Tx) {
    let st = state(s);
    st.tab = Tab::Pages;
    st.mode = Mode::View;
    if st.selected.as_deref() != Some(slug) {
        st.selected = Some(slug.to_owned());
        st.page = None;
        st.page_missing = false;
    }
    tx.instant();
}

pub fn open_new(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    st.tab = Tab::Pages;
    st.mode = Mode::New;
    st.form = Form { title: TextEdit::default(), ..Form::default() };
    st.form.title.focused = true;
    tx.focus("wiki-form-title", false);
}

pub fn start_edit(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    let Some(page) = st.page.clone() else { return };
    st.mode = Mode::Edit;
    st.form = Form {
        title: TextEdit::new(&page.info.title),
        summary: TextEdit::new(&page.info.summary),
        content: TextEdit::new(&page.content),
        base_version: page.info.version,
        slug_of: page.info.slug.clone(),
        ..Form::default()
    };
    st.form.content.focused = true;
    tx.focus("wiki-form-content", false);
}

pub fn cancel_edit(s: &mut App, tx: &mut Tx) {
    let st = state(s);
    st.mode = Mode::View;
    st.form.error = None;
    tx.instant();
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
    let (title, summary, content) = (form.title.text.trim().to_owned(), form.summary.text.trim().to_owned(), form.content.text.clone());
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
        Mode::View | Mode::History | Mode::Deleted => {}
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
    st.mode = Mode::History;
    st.versions = Versions::Unread;
    tx.instant();
}

pub fn open_deleted(s: &mut App, tx: &mut Tx) {
    state(s).mode = Mode::Deleted;
    tx.instant();
}

/// Leaves the earlier versions or the deleted pages for the selected page.
pub fn close_versions(s: &mut App, tx: &mut Tx) {
    state(s).mode = Mode::View;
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
    }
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
