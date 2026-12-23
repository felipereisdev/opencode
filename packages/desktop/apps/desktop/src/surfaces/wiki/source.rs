//! Wiki reads and edits against the active server, off the UI thread: the page list with the
//! pending proposals (polled lightly while the wiki is open), the selected page, search, and
//! the page and proposal actions.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use opencode_kit::client::{Server, is_task_endpoint_unsupported};
use opencode_kit::model::{WikiPage, WikiPageEdit, WikiPageSummary, WikiProposal, WikiProposalKind, WikiProposalStatus, WikiScan, WikiSearchHit, WikiVersion};
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::WireError;
use rune::Tx;

use crate::{App, Route};

use super::{Event, Filter, Mode, State, Versions, WIKI_STATE};

/// Seconds between list reads while the wiki is open: light, so the proposal count stays fresh.
const POLL_INTERVAL: f64 = 10.0;
/// The same while a scan runs, whose proposals arrive as it goes.
const SCAN_POLL_INTERVAL: f64 = 3.0;
/// Hits a search asks for.
const SEARCH_LIMIT: u32 = 10;

/// Where the project's page list stands.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Fetch {
    #[default]
    Idle,
    Pending,
    Loaded,
    /// The server has no wiki routes.
    Unsupported,
    Failed(String),
}

type Lists = (Vec<WikiPageSummary>, Vec<WikiProposal>, Option<WikiScan>);

pub enum BgResult {
    /// The pages, the pending proposals and the last scan.
    List { server: ServerKey, project: String, res: Result<Lists, WireError> },
    /// Accepted and rejected proposals, newest first.
    Decided { project: String, res: Result<Vec<WikiProposal>, WireError> },
    /// The selected page.
    Page { project: String, slug: String, res: Result<WikiPage, WireError> },
    /// A page as it stands, for a proposal's preview; `None` when it is gone.
    Current { project: String, slug: String, page: Option<WikiPage> },
    /// The earlier versions of page `slug`.
    Versions { project: String, slug: String, res: Result<Vec<WikiVersion>, WireError> },
    /// The project's deleted pages.
    Deleted { project: String, res: Result<Vec<WikiVersion>, WireError> },
    /// Version `id` put back as its page's newest one.
    Restored { project: String, id: String, res: Result<WikiPage, WireError> },
    /// A scan was asked for.
    Scan { project: String, res: Result<Option<WikiScan>, WireError> },
    Search { project: String, query: String, res: Result<Vec<WikiSearchHit>, WireError> },
    /// A page saved from the editor.
    Saved { project: String, res: Result<WikiPage, WireError> },
    /// A delete, accept or reject finished; `id` is the page slug or proposal id it was for.
    Done { id: String, res: Result<(), WireError> },
}

fn spawn(s: &App, name: &str, run: opencode_kit::async_task::BoxFuture<'static, BgResult>) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    let (results, has_results) = (Arc::clone(&st.results), Arc::clone(&st.has_results));
    let waker = s.launch.inbox_wake.clone().or_else(|| (*s.waker).clone());
    opencode_kit::async_task::spawn_async(name, async move {
        let msg = run.await;
        if let Ok(mut q) = results.lock() {
            q.push(msg);
        }
        has_results.store(true, Ordering::Release);
        if let Some(w) = waker {
            w();
        }
    })
    .is_ok()
}

/// The active server's handle: the wiki always shows the active server.
fn server(s: &App) -> Option<Server> {
    match &*s.source {
        crate::Source::Live { server, .. } => Some(server.clone()),
        _ => None,
    }
}

/// Applies finished requests, then reads what the open wiki shows when it is due.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let mut changed = false;
    if s.kernel.slots.untracked(&WIKI_STATE).has_results.swap(false, Ordering::AcqRel) {
        let drained = s.kernel.slots.untracked(&WIKI_STATE).results.lock().map(|mut q| std::mem::take(&mut *q));
        for msg in drained.unwrap_or_default() {
            changed |= apply(s, msg, tx);
        }
    }
    if *s.route != Route::Wiki || s.settings_open() {
        return changed;
    }
    let Some(project) = super::project_id(s) else { return changed };
    let active = crate::servers::runtime::active(s).clone();
    {
        let st = s.kernel.slots.untracked(&WIKI_STATE);
        let switched = st.server.as_ref().is_some_and(|k| !crate::servers::runtime::same_peer_key(k, &active));
        if switched || st.project.as_deref() != Some(project.as_str()) {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.server = Some(active.clone());
            st.project = Some(project.clone());
            st.forget();
            changed = true;
        }
    }
    let Some(server) = server(s) else { return changed };
    changed |= poll_list(s, &server, &active, &project, now);
    changed |= poll_page(s, &server, &project);
    changed |= poll_search(s, &server, &project);
    changed |= poll_decided(s, &server, &project);
    changed |= poll_currents(s, &server, &project);
    changed |= poll_versions(s, &server, &project);
    changed |= poll_deleted(s, &server, &project);
    if changed {
        tx.instant();
    }
    changed
}

fn poll_list(s: &mut App, server: &Server, active: &ServerKey, project: &str, now: f64) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    if st.list_pending || now < st.next_poll.get() {
        return false;
    }
    st.next_poll.set(now + if super::scanning(st) { SCAN_POLL_INTERVAL } else { POLL_INTERVAL });
    let (server, key, id) = (server.clone(), active.clone(), project.to_owned());
    let started = spawn(s, "wiki-list", Box::pin(async move {
        let res = async {
            let pages = server.wiki_pages(&id).await?;
            let pending = server.wiki_proposals(&id, WikiProposalStatus::Pending).await?;
            // A server without scans still has a wiki.
            let scan = server.wiki_scan(&id).await.ok().flatten();
            Ok((pages, pending, scan))
        }
        .await;
        BgResult::List { server: key, project: id, res }
    }));
    if !started {
        return false;
    }
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.list_pending = true;
    if st.fetch == Fetch::Idle {
        st.fetch = Fetch::Pending;
    }
    true
}

/// Reads the selected page once it is chosen, or again after a change or a conflict.
fn poll_page(s: &mut App, server: &Server, project: &str) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    let Some(slug) = st.selected.clone() else { return false };
    let have = st.page.as_ref().is_some_and(|p| p.info.slug == slug);
    if have || st.page_loading || st.page_missing {
        return false;
    }
    let (server, id) = (server.clone(), project.to_owned());
    let started = spawn(s, "wiki-page", Box::pin(async move {
        let res = server.wiki_page(&id, &slug).await;
        BgResult::Page { project: id, slug, res }
    }));
    if started {
        s.kernel.slots.get_mut(&WIKI_STATE).page_loading = true;
    }
    started
}

/// Searches when the field's text differs from the last query asked, one request at a time.
fn poll_search(s: &mut App, server: &Server, project: &str) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    let query = st.query.text.trim().to_owned();
    if st.searching || query == st.searched {
        return false;
    }
    if query.is_empty() {
        let st = s.kernel.slots.get_mut(&WIKI_STATE);
        st.searched.clear();
        st.hits.clear();
        return true;
    }
    let (server, id, asked) = (server.clone(), project.to_owned(), query.clone());
    let started = spawn(s, "wiki-search", Box::pin(async move {
        let res = server.wiki_search(&id, &asked, SEARCH_LIMIT).await;
        BgResult::Search { project: id, query: asked, res }
    }));
    if started {
        let st = s.kernel.slots.get_mut(&WIKI_STATE);
        st.searching = true;
        st.searched = query;
    }
    started
}

/// Reads the accepted and rejected proposals while the filter shows them.
fn poll_decided(s: &mut App, server: &Server, project: &str) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    if st.tab != super::Tab::Proposals || st.filter != Filter::Decided || st.decided.is_some() || st.decided_loading {
        return false;
    }
    let (server, id) = (server.clone(), project.to_owned());
    let started = spawn(s, "wiki-decided", Box::pin(async move {
        let res = async {
            let mut all = server.wiki_proposals(&id, WikiProposalStatus::Accepted).await?;
            all.extend(server.wiki_proposals(&id, WikiProposalStatus::Rejected).await?);
            all.sort_by_key(|p| std::cmp::Reverse(p.updated));
            Ok(all)
        }
        .await;
        BgResult::Decided { project: id, res }
    }));
    if started {
        s.kernel.slots.get_mut(&WIKI_STATE).decided_loading = true;
    }
    started
}

/// Reads the pages an expanded update or delete proposal changes, for its preview.
fn poll_currents(s: &mut App, server: &Server, project: &str) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    let wanted: Vec<String> = st
        .pending
        .iter()
        .chain(st.decided.iter().flatten())
        .filter(|p| p.kind != WikiProposalKind::Create && st.expanded.contains(&p.id) && !st.currents.contains_key(&p.slug))
        .map(|p| p.slug.clone())
        .collect();
    let mut started = false;
    for slug in wanted {
        let (server, id, want) = (server.clone(), project.to_owned(), slug.clone());
        if spawn(s, "wiki-current", Box::pin(async move {
            let page = server.wiki_page(&id, &want).await.ok();
            BgResult::Current { project: id, slug: want, page }
        })) {
            // `None` until it arrives keeps one request per page.
            s.kernel.slots.get_mut(&WIKI_STATE).currents.insert(slug, None);
            started = true;
        }
    }
    started
}

/// Reads the selected page's earlier versions while its history is open.
fn poll_versions(s: &mut App, server: &Server, project: &str) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    if st.mode != Mode::History || st.versions != Versions::Unread {
        return false;
    }
    let Some(slug) = st.selected.clone() else { return false };
    let (server, id) = (server.clone(), project.to_owned());
    let started = spawn(s, "wiki-versions", Box::pin(async move {
        let res = server.wiki_versions(&id, &slug).await;
        BgResult::Versions { project: id, slug, res }
    }));
    if started {
        s.kernel.slots.get_mut(&WIKI_STATE).versions = Versions::Loading;
    }
    started
}

/// Reads the deleted pages once the pages are listed, and again after the list changes.
fn poll_deleted(s: &mut App, server: &Server, project: &str) -> bool {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    if st.fetch != Fetch::Loaded || st.deleted != Versions::Unread {
        return false;
    }
    let (server, id) = (server.clone(), project.to_owned());
    let started = spawn(s, "wiki-deleted", Box::pin(async move {
        let res = server.wiki_deleted(&id).await;
        BgResult::Deleted { project: id, res }
    }));
    if started {
        s.kernel.slots.get_mut(&WIKI_STATE).deleted = Versions::Loading;
    }
    started
}

/// Takes a page as the server answered it, after a save or a restore, and shows it if the screen
/// that asked is still open: one the person left since does not come back over the next.
fn store(st: &mut State, page: WikiPage, open: bool) {
    st.currents.remove(&page.info.slug);
    st.searched.clear();
    st.next_poll.set(0.0);
    if open {
        st.form = super::Form::default();
        st.mode = st.mode.step(Event::Stored);
        st.selected = Some(page.info.slug.clone());
    }
    if st.selected.as_deref() == Some(page.info.slug.as_str()) && st.mode.reads() {
        st.page = Some(page);
        st.page_missing = false;
    }
}

fn failed(s: &mut App, wire: &WireError) {
    crate::status_toast::failed_wire(s, opencode_i18n::t!("wiki.action.failed"), wire);
}

fn apply(s: &mut App, msg: BgResult, tx: &mut Tx) -> bool {
    let current = s.kernel.slots.untracked(&WIKI_STATE).project.clone();
    let here = |project: &str| current.as_deref() == Some(project);
    match msg {
        BgResult::List { server, project, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.list_pending = false;
            let active = st.server.clone();
            if !here(&project) || !active.is_some_and(|k| crate::servers::runtime::same_peer_key(&k, &server)) {
                return false;
            }
            match res {
                Ok((pages, pending, scan)) => {
                    // A page changed elsewhere is read again.
                    if let Some(page) = &st.page
                        && pages.iter().any(|p| p.slug == page.info.slug && p.version != page.info.version)
                        && st.mode.reads()
                    {
                        st.page = None;
                    }
                    // A page that came or went elsewhere (Jev accepted a deletion, say) changes the deleted ones.
                    if pages.len() != st.pages.len() || pages.iter().zip(&st.pages).any(|(a, b)| a.id != b.id) {
                        st.deleted = Versions::Unread;
                    }
                    if st.selected.is_none() && st.mode != Mode::New {
                        st.selected = pages.first().map(|p| p.slug.clone());
                    }
                    st.pages = pages;
                    st.pending = pending;
                    // One read before the scan started would bring the previous one back.
                    if !st.scan_starting && scan.as_ref().map_or(0, |s| s.started) >= st.scan.as_ref().map_or(0, |s| s.started) {
                        st.scan = scan;
                    }
                    st.fetch = Fetch::Loaded;
                }
                Err(e) if is_task_endpoint_unsupported(&e) => {
                    st.pages.clear();
                    st.pending.clear();
                    st.fetch = Fetch::Unsupported;
                }
                Err(e) => st.fetch = Fetch::Failed(e.to_string()),
            }
            true
        }
        BgResult::Decided { project, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.decided_loading = false;
            if !here(&project) {
                return false;
            }
            match res {
                Ok(list) => st.decided = Some(list),
                Err(wire) => {
                    st.decided = Some(Vec::new());
                    failed(s, &wire);
                }
            }
            true
        }
        BgResult::Page { project, slug, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.page_loading = false;
            if !here(&project) || st.selected.as_deref() != Some(slug.as_str()) {
                return false;
            }
            match res {
                Ok(page) => {
                    if std::mem::take(&mut st.reload_editor) && st.mode == Mode::Edit {
                        let form = &mut st.form;
                        form.title = rune::TextEdit::new(&page.info.title);
                        form.summary = rune::TextEdit::new(&page.info.summary);
                        form.content = rune::TextEdit::new(&page.content);
                        form.base_version = page.info.version;
                    }
                    st.currents.insert(page.info.slug.clone(), Some(page.clone()));
                    st.page = Some(page);
                }
                Err(_) => st.page_missing = true,
            }
            true
        }
        BgResult::Current { project, slug, page } => {
            if !here(&project) {
                return false;
            }
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.currents.insert(slug, page);
            true
        }
        BgResult::Versions { project, slug, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            if !here(&project) || st.selected.as_deref() != Some(slug.as_str()) || st.versions != Versions::Loading {
                return false;
            }
            st.versions = res.map_or(Versions::Failed, Versions::Loaded);
            true
        }
        BgResult::Deleted { project, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            if !here(&project) || st.deleted != Versions::Loading {
                return false;
            }
            st.deleted = res.map_or(Versions::Failed, Versions::Loaded);
            true
        }
        BgResult::Restored { project, id, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.busy.retain(|b| b != &id);
            if !here(&project) {
                return false;
            }
            match res {
                Ok(page) => {
                    st.deleted = Versions::Unread;
                    let open = matches!(st.mode, Mode::History | Mode::Deleted);
                    store(st, page, open);
                }
                Err(wire) => failed(s, &wire),
            }
            tx.instant();
            true
        }
        BgResult::Scan { project, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            if !here(&project) {
                return false;
            }
            st.scan_starting = false;
            st.next_poll.set(0.0);
            match res {
                Ok(scan) => st.scan = scan,
                Err(wire) => failed(s, &wire),
            }
            tx.instant();
            true
        }
        BgResult::Search { project, query, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.searching = false;
            if !here(&project) || query != st.searched {
                return true;
            }
            st.hits = res.unwrap_or_default();
            true
        }
        BgResult::Saved { project, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            let open = std::mem::take(&mut st.form.saving);
            if !here(&project) {
                return false;
            }
            match res {
                Ok(page) => store(st, page, open),
                Err(wire) if !open => failed(s, &wire),
                Err(wire) => {
                    // The server's own words: the page changed, the slug is taken, a field is too long.
                    let words = wire.message().map_or_else(|| wire.to_string(), str::to_owned);
                    st.form.error = Some(words);
                }
            }
            tx.instant();
            true
        }
        BgResult::Done { id, res } => {
            let st = s.kernel.slots.get_mut(&WIKI_STATE);
            st.busy.retain(|b| b != &id);
            st.next_poll.set(0.0);
            st.decided = None;
            st.deleted = Versions::Unread;
            // An accepted proposal may change the open page.
            if st.mode.reads() {
                st.page = None;
            }
            st.currents.clear();
            st.searched.clear();
            if let Err(wire) = res {
                failed(s, &wire);
            }
            true
        }
    }
}

pub fn create(s: &mut App, project: String, slug: String, title: String, summary: String, content: String, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    spawn(s, "wiki-create", Box::pin(async move {
        let res = server.create_wiki_page(&project, &slug, &title, &summary, &content).await;
        BgResult::Saved { project, res }
    }));
    tx.instant();
}

pub fn update(s: &mut App, project: String, slug: String, edit: WikiPageEdit, base_version: u64, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    spawn(s, "wiki-update", Box::pin(async move {
        let res = server.update_wiki_page(&project, &slug, &edit, base_version).await;
        BgResult::Saved { project, res }
    }));
    tx.instant();
}

pub fn delete(s: &mut App, project: String, slug: String, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    let (id, busy) = (slug.clone(), slug.clone());
    if spawn(s, "wiki-delete", Box::pin(async move { BgResult::Done { id, res: server.delete_wiki_page(&project, &slug).await } })) {
        s.kernel.slots.get_mut(&WIKI_STATE).busy.push(busy);
    }
    tx.instant();
}

/// Puts version `id` back as its page's newest one.
pub fn restore(s: &mut App, project: String, id: String, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    let busy = id.clone();
    if spawn(s, "wiki-restore", Box::pin(async move {
        let res = server.restore_wiki_version(&project, &id).await;
        BgResult::Restored { project, id, res }
    })) {
        s.kernel.slots.get_mut(&WIKI_STATE).busy.push(busy);
    }
    tx.instant();
}

/// Has the server's wiki agent read the whole project.
pub fn start_scan(s: &mut App, project: String, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    if spawn(s, "wiki-scan", Box::pin(async move {
        let res = server.start_wiki_scan(&project).await;
        BgResult::Scan { project, res }
    })) {
        s.kernel.slots.get_mut(&WIKI_STATE).scan_starting = true;
    }
    tx.instant();
}

/// Accepts or rejects proposal `id`.
pub fn decide(s: &mut App, project: String, id: String, accept: bool, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    let back = id.clone();
    let proposal = id.clone();
    let started = spawn(s, "wiki-decide", Box::pin(async move {
        let res = if accept {
            server.accept_wiki_proposal(&project, &proposal).await.map(|_| ())
        } else {
            server.reject_wiki_proposal(&project, &proposal, None).await.map(|_| ())
        };
        BgResult::Done { id: back, res }
    }));
    if started {
        s.kernel.slots.get_mut(&WIKI_STATE).busy.push(id);
    }
    tx.instant();
}
