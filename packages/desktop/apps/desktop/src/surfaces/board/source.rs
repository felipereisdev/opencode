//! Board polling and task actions against the active server, off the UI thread.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use opencode_feature_settings::SettingsHost as _;
use opencode_kit::client::{Server, TaskAction, TaskEndpoint};
use opencode_kit::model::{BoardSettings, GitHostConnection, ModelRef, ProjectSettings, TaskAttachment, TaskComment, TaskInfo, TaskKind, TaskStatus, WikiSettings};
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::{WireError, WireKind};
use rune::Tx;
use serde_json::{Value, json};

use crate::{App, Route};

use super::editor::{self, Field};
use super::git_hosts;
use super::{BOARD_STATE, Column, Draft, PendingFile, SettingsScroll};

/// Seconds between list requests while a task moves, and while every task waits.
const BUSY_INTERVAL: f64 = 1.5;
const IDLE_INTERVAL: f64 = 5.0;
/// Seconds between refreshes of the open task's comments and attachments.
const DETAIL_INTERVAL: f64 = 4.0;
/// Settings › Board's page id, served through the settings plugin pages.
pub const SETTINGS_PAGE: &str = "board";

/// Where the active server's task list stands.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Fetch {
    #[default]
    Idle,
    Pending { server: ServerKey },
    Loaded { server: ServerKey },
    /// The server has no task routes.
    Unsupported { server: ServerKey },
    Failed { server: ServerKey, message: String },
}

impl Fetch {
    fn server(&self) -> Option<&ServerKey> {
        match self {
            Self::Idle => None,
            Self::Pending { server }
            | Self::Loaded { server }
            | Self::Unsupported { server }
            | Self::Failed { server, .. } => Some(server),
        }
    }
}

type Lists = (Vec<TaskComment>, Vec<TaskAttachment>);

pub enum BgResult {
    List { server: ServerKey, res: Result<TaskEndpoint<Vec<TaskInfo>>, String> },
    /// A create, action or edit finished; `id` is the task it was for, if any.
    Done { id: Option<String>, res: Result<(), WireError> },
    /// The open task's comments and attachments.
    Detail { id: String, res: Result<Lists, WireError> },
    /// Board settings, read or saved.
    Settings { res: Result<BoardSettings, WireError> },
    /// A project's role-model overrides, read or saved.
    ProjectSettings { project: String, res: Result<ProjectSettings, WireError> },
    /// The wiki's settings, read or saved.
    WikiSettings { res: Result<WikiSettings, WireError> },
    /// Saved git host connections, read from the active server.
    GitHostList { server: ServerKey, res: Result<Vec<GitHostConnection>, WireError> },
    /// A git host connection created, renamed, or rotated.
    GitHostSaved { server: ServerKey, res: Result<GitHostConnection, WireError> },
    /// A git host connection removed.
    GitHostRemoved { server: ServerKey, id: String, res: Result<(), WireError> },
    /// An attachment finished uploading.
    Uploaded { res: Result<(), WireError> },
    /// An attachment was saved, at this path when it is a file on disk.
    Saved { res: Result<Option<PathBuf>, String> },
    /// A file uploaded from an editor, to put in its text.
    Inserted { field: Field, attached: bool, res: Result<PendingFile, WireError> },
}

/// What an editor uploads: a picked or dropped file (on disk or in the browser), or pasted bytes.
pub enum Payload {
    File(rune::FileHandle),
    Bytes { name: String, bytes: Vec<u8> },
}

/// A picked file's name and bytes, read off the UI thread (a browser `File` reads asynchronously).
async fn read_handle(handle: &rune::FileHandle) -> Result<(String, Vec<u8>), WireError> {
    let name = if handle.name().is_empty() { "file".to_owned() } else { handle.name().to_owned() };
    handle
        .read()
        .await
        .map(|bytes| (name.clone(), bytes))
        .map_err(|e| WireError::new("READ", &name, opencode_kit::wire_error::WireKind::Shape(e.to_string())))
}

fn spawn(s: &App, name: &str, run: opencode_kit::async_task::BoxFuture<'static, BgResult>) -> bool {
    let st = s.kernel.slots.untracked(&BOARD_STATE);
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

/// The active server's handle: the board always shows the active server.
fn server(s: &App) -> Option<Server> {
    match &*s.source {
        crate::Source::Live { server, .. } => Some(server.clone()),
        _ => None,
    }
}

fn moving(tasks: &[TaskInfo]) -> bool {
    tasks.iter().any(|t| {
        matches!(t.status, TaskStatus::Queued | TaskStatus::Running | TaskStatus::Publishing)
            || matches!(t.describe, Some(opencode_kit::model::TaskDescribe::Running))
    })
}

/// Whether Settings shows the Board page.
pub fn settings_page_open(s: &App) -> bool {
    s.settings_open()
        && matches!(&s.settings_pages().page, opencode_feature_settings::pages::Page::Plugin(id) if id == SETTINGS_PAGE)
}

/// Applies finished requests, then refreshes what the open board, task page or settings page shows.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let mut changed = false;
    if s.kernel.slots.untracked(&BOARD_STATE).has_results.swap(false, Ordering::AcqRel) {
        let drained = s.kernel.slots.untracked(&BOARD_STATE).results.lock().map(|mut q| std::mem::take(&mut *q));
        for msg in drained.unwrap_or_default() {
            changed |= apply(s, msg, tx);
        }
    }
    if settings_page_open(s) {
        changed |= load_settings(s, tx);
        changed |= load_wiki_settings(s, tx);
        changed |= load_git_hosts(s, tx);
        if s.kernel.slots.untracked(&BOARD_STATE).settings.scroll == SettingsScroll::GitHosts {
            s.kernel.slots.get_mut(&BOARD_STATE).settings.scroll = SettingsScroll::Idle;
            tx.scroll_to_bottom_instant("settings");
            tx.instant();
            changed = true;
        }
    }
    if *s.route != Route::Board || s.settings_open() {
        return changed;
    }
    changed |= poll_detail(s, now);
    let active = crate::servers::runtime::active(s).clone();
    let st = s.kernel.slots.untracked(&BOARD_STATE);
    let switched = st.fetch.server().is_some_and(|k| !crate::servers::runtime::same_peer_key(k, &active));
    if matches!(st.fetch, Fetch::Pending { .. }) && !switched || now < st.next_poll.get() && !switched {
        return changed;
    }
    let Some(server) = server(s) else { return changed };
    let interval = if moving(&st.tasks) { BUSY_INTERVAL } else { IDLE_INTERVAL };
    st.next_poll.set(now + interval);
    let key = active.clone();
    let started = spawn(s, "board-list", Box::pin(async move {
        BgResult::List { server: key, res: server.list_tasks().await.map_err(|e| e.to_string()) }
    }));
    if started {
        let st = s.kernel.slots.get_mut(&BOARD_STATE);
        if switched {
            st.tasks.clear();
            st.column = None;
            st.detail = None;
        }
        st.fetch = Fetch::Pending { server: active };
        tx.instant();
        return true;
    }
    changed
}

/// Fetches the open task's comments and attachments when due.
fn poll_detail(s: &mut App, now: f64) -> bool {
    let st = s.kernel.slots.untracked(&BOARD_STATE);
    let Some(id) = st.detail.as_ref().map(|d| d.id.clone()) else { return false };
    if now < st.next_detail.get() {
        return false;
    }
    st.next_detail.set(now + DETAIL_INTERVAL);
    let Some(server) = server(s) else { return false };
    spawn(s, "board-detail", Box::pin(async move {
        let res = async {
            let comments = server.task_comments(&id).await?;
            let attachments = server.task_attachments(&id).await?;
            Ok((comments, attachments))
        }
        .await;
        BgResult::Detail { id, res }
    }))
}

/// Reads the board settings once a visit, and the model catalog they pick from.
fn load_settings(s: &mut App, tx: &mut Tx) -> bool {
    let st = s.kernel.slots.untracked(&BOARD_STATE);
    if st.settings.value.is_some() || st.settings.loading {
        return false;
    }
    let Some(server) = server(s) else { return false };
    if !spawn(s, "board-settings", Box::pin(async move { BgResult::Settings { res: server.board_settings().await } })) {
        return false;
    }
    s.kernel.slots.get_mut(&BOARD_STATE).settings.loading = true;
    s.sync_catalogs(None);
    tx.instant();
    true
}

/// Reads the wiki's settings once a visit, beside the board's.
fn load_wiki_settings(s: &mut App, tx: &mut Tx) -> bool {
    let st = s.kernel.slots.untracked(&BOARD_STATE);
    if st.settings.wiki.is_some() || st.settings.wiki_loading || st.settings.wiki_failed {
        return false;
    }
    let Some(server) = server(s) else { return false };
    if !spawn(s, "board-wiki-settings", Box::pin(async move { BgResult::WikiSettings { res: server.wiki_settings().await } })) {
        return false;
    }
    s.kernel.slots.get_mut(&BOARD_STATE).settings.wiki_loading = true;
    tx.instant();
    true
}

/// Reads project `id`'s role-model overrides.
pub fn load_project_settings(s: &mut App, id: &str, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    let project = id.to_owned();
    let started = spawn(s, "board-project-settings", Box::pin(async move {
        let res = server.project_board_settings(&project).await;
        BgResult::ProjectSettings { project, res }
    }));
    if started && let Some(scope) = s.kernel.slots.get_mut(&BOARD_STATE).settings.scope.as_mut().filter(|c| c.id == id) {
        scope.loading = true;
        scope.failed = false;
    }
    tx.instant();
}

/// Saves project `id`'s changed overrides (`Task.ProjectSettingsInput` fields; `null` inherits).
pub fn save_project_settings(s: &mut App, id: &str, changes: Value, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    let project = id.to_owned();
    spawn(s, "board-project-settings-save", Box::pin(async move {
        let res = server.update_project_board_settings(&project, changes).await;
        BgResult::ProjectSettings { project, res }
    }));
    tx.instant();
}

/// Turns Jev's curation of wiki proposals on or off.
pub fn save_wiki_settings(s: &mut App, auto_curate: bool, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    if spawn(s, "board-wiki-settings-save", Box::pin(async move { BgResult::WikiSettings { res: server.update_wiki_settings(auto_curate).await } })) {
        s.kernel.slots.get_mut(&BOARD_STATE).settings.wiki_saving = true;
    }
    tx.instant();
}

/// Loads the active server's git host connections once a visit.
fn load_git_hosts(s: &mut App, tx: &mut Tx) -> bool {
    if !matches!(s.kernel.slots.untracked(&BOARD_STATE).settings.git_hosts.load, git_hosts::Load::Idle) {
        return false;
    }
    if server(s).is_none() {
        return false;
    }
    dispatch_git_hosts(s, git_hosts::Event::LoadRequested, tx);
    true
}

/// Steps the git host connections state machine and executes any returned async effect.
pub fn dispatch_git_hosts(s: &mut App, event: git_hosts::Event, tx: &mut Tx) {
    let focus = match &event {
        git_hosts::Event::OpenAdd => Some("board-git-hosts-add-name"),
        git_hosts::Event::OpenRename { .. } => Some("board-git-hosts-rename-input"),
        git_hosts::Event::OpenReplaceToken { .. } => Some("board-git-hosts-token-input"),
        _ => None,
    };
    let effect = git_hosts::step(&mut s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts, event);
    if let Some(key) = focus {
        tx.focus_when_shown(key, false);
    }
    tx.instant();
    let Some(effect) = effect else { return };
    let key = crate::servers::runtime::active(s).clone();
    let started = match (server(s), &effect) {
        (Some(server), git_hosts::Effect::Fetch) => spawn(
            s,
            "board-git-hosts-list",
            Box::pin(async move { BgResult::GitHostList { server: key, res: server.git_host_connections().await } }),
        ),
        (Some(server), git_hosts::Effect::Create { provider, name, url, token }) => {
            let (provider, name, url, token) = (*provider, name.clone(), url.clone(), token.clone());
            spawn(
                s,
                "board-git-hosts-create",
                Box::pin(async move {
                    BgResult::GitHostSaved {
                        server: key,
                        res: server.create_git_host_connection(provider, &name, &url, &token).await,
                    }
                }),
            )
        }
        (Some(server), git_hosts::Effect::Rename { id, name }) => {
            let (id, name) = (id.clone(), name.clone());
            spawn(
                s,
                "board-git-hosts-rename",
                Box::pin(async move {
                    BgResult::GitHostSaved {
                        server: key,
                        res: server.update_git_host_connection(&id, json!({ "name": name })).await,
                    }
                }),
            )
        }
        (Some(server), git_hosts::Effect::ReplaceToken { id, token }) => {
            let (id, token) = (id.clone(), token.clone());
            spawn(
                s,
                "board-git-hosts-token",
                Box::pin(async move {
                    BgResult::GitHostSaved {
                        server: key,
                        res: server.update_git_host_connection(&id, json!({ "token": token })).await,
                    }
                }),
            )
        }
        (Some(server), git_hosts::Effect::Remove { id }) => {
            let id = id.clone();
            spawn(
                s,
                "board-git-hosts-remove",
                Box::pin(async move {
                    let res = server.delete_git_host_connection(&id).await;
                    BgResult::GitHostRemoved { server: key, id, res }
                }),
            )
        }
        (None, _) => false,
    };
    if !started {
        let msg = opencode_i18n::t!("board.settings.gitHostsUnreachable").to_owned();
        let revert = match effect {
            git_hosts::Effect::Fetch => git_hosts::Event::Loaded(Err(msg)),
            git_hosts::Effect::Create { .. } | git_hosts::Effect::Rename { .. } | git_hosts::Effect::ReplaceToken { .. } => {
                git_hosts::Event::Saved(Err(msg))
            }
            git_hosts::Effect::Remove { id } => git_hosts::Event::Removed { id, res: Err(msg) },
        };
        git_hosts::step(&mut s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts, revert);
    }
}

/// Extracts the server's human-readable explanation for inline display without exposing tokens.
fn git_host_error_message(wire: &WireError) -> String {
    if let Some(msg) = wire.message() {
        return msg.to_owned();
    }
    match &wire.kind {
        WireKind::Unreachable(_) => opencode_i18n::t!("board.settings.gitHostsUnreachable").to_owned(),
        WireKind::TimedOut => opencode_i18n::t!("board.settings.gitHostsTimedOut").to_owned(),
        WireKind::Tls(msg) => msg.clone(),
        other => other.to_string(),
    }
}

/// Forgets the settings read, so the next visit to the page reads them again.
pub fn forget_settings(s: &mut App) {
    let settings = &mut s.kernel.slots.get_mut(&BOARD_STATE).settings;
    settings.value = None;
    settings.scope = None;
    settings.wiki = None;
    settings.wiki_failed = false;
    settings.git_hosts = git_hosts::State::default();
    settings.scroll = SettingsScroll::Idle;
}

fn apply(s: &mut App, msg: BgResult, tx: &mut Tx) -> bool {
    match msg {
        BgResult::List { server, res } => {
            let active = crate::servers::runtime::active(s).clone();
            if !crate::servers::runtime::same_peer_key(&server, &active) {
                return false;
            }
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            match res {
                Ok(TaskEndpoint::Supported(tasks)) => {
                    st.tasks = tasks;
                    st.column = st.column.or_else(|| Column::start(&st.tasks));
                    st.fetch = Fetch::Loaded { server };
                }
                Ok(TaskEndpoint::Unsupported) => {
                    st.tasks.clear();
                    st.fetch = Fetch::Unsupported { server };
                }
                Err(message) => st.fetch = Fetch::Failed { server, message },
            }
            true
        }
        BgResult::Done { id, res } => {
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            if let Some(id) = &id {
                st.busy.retain(|b| b != id);
            }
            st.next_poll.set(0.0);
            st.next_detail.set(0.0);
            if let Err(wire) = res {
                crate::status_toast::failed_wire(s, opencode_i18n::t!("board.action.failed"), &wire);
            }
            true
        }
        BgResult::Detail { id, res } => {
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            let Some(detail) = st.detail.as_mut().filter(|d| d.id == id) else { return false };
            if let Ok((comments, attachments)) = res {
                detail.comments = comments;
                detail.attachments = attachments;
            }
            detail.loaded = true;
            true
        }
        BgResult::Settings { res } => {
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            st.settings.loading = false;
            st.settings.saving = false;
            match res {
                Ok(value) => {
                    if value.jev_key {
                        st.settings.key = rune::TextEdit::default();
                    }
                    st.settings.value = Some(value);
                }
                Err(wire) => {
                    // Keeps the last value read, so a refused key leaves the page as it was.
                    if st.settings.value.is_none() {
                        st.settings.value = Some(BoardSettings::default());
                    }
                    crate::status_toast::failed_wire(s, opencode_i18n::t!("board.settings.failed"), &wire);
                }
            }
            tx.instant();
            true
        }
        BgResult::ProjectSettings { project, res } => {
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            // A reply for a project no longer in scope is dropped.
            let Some(scope) = st.settings.scope.as_mut().filter(|c| c.id == project) else { return false };
            scope.loading = false;
            match res {
                Ok(value) => {
                    scope.value = Some(value);
                    scope.failed = false;
                }
                Err(wire) => {
                    if scope.value.is_none() {
                        scope.failed = true;
                    } else {
                        crate::status_toast::failed_wire(s, opencode_i18n::t!("board.settings.failed"), &wire);
                    }
                }
            }
            tx.instant();
            true
        }
        BgResult::WikiSettings { res } => {
            let settings = &mut s.kernel.slots.get_mut(&BOARD_STATE).settings;
            settings.wiki_loading = false;
            settings.wiki_saving = false;
            match res {
                Ok(value) => settings.wiki = Some(value),
                Err(wire) => {
                    if settings.wiki.is_none() {
                        settings.wiki_failed = true;
                    } else {
                        crate::status_toast::failed_wire(s, opencode_i18n::t!("board.settings.failed"), &wire);
                    }
                }
            }
            tx.instant();
            true
        }
        BgResult::GitHostList { server, res } => {
            if !crate::servers::runtime::same_peer_key(&server, crate::servers::runtime::active(s)) {
                return false;
            }
            let mapped = res.map_err(|w| git_host_error_message(&w));
            git_hosts::step(&mut s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts, git_hosts::Event::Loaded(mapped));
            tx.instant();
            true
        }
        BgResult::GitHostSaved { server, res } => {
            if !crate::servers::runtime::same_peer_key(&server, crate::servers::runtime::active(s)) {
                return false;
            }
            let mapped = res.map_err(|w| git_host_error_message(&w));
            git_hosts::step(&mut s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts, git_hosts::Event::Saved(mapped));
            tx.instant();
            true
        }
        BgResult::GitHostRemoved { server, id, res } => {
            if !crate::servers::runtime::same_peer_key(&server, crate::servers::runtime::active(s)) {
                return false;
            }
            let mapped = match res {
                Ok(()) => Ok(()),
                Err(wire) => {
                    let msg = git_host_error_message(&wire);
                    crate::status_toast::failed_wire(s, opencode_i18n::t!("board.settings.gitHostsRemoveFailed"), &wire);
                    Err(msg)
                }
            };
            git_hosts::step(
                &mut s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts,
                git_hosts::Event::Removed { id, res: mapped },
            );
            tx.instant();
            true
        }
        BgResult::Uploaded { res } => {
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            if let Some(detail) = st.detail.as_mut() {
                detail.uploading = detail.uploading.saturating_sub(1);
            }
            st.next_detail.set(0.0);
            st.next_poll.set(0.0);
            if let Err(wire) = res {
                crate::status_toast::failed_wire(s, opencode_i18n::t!("board.action.failed"), &wire);
            }
            true
        }
        BgResult::Inserted { field, attached, res } => {
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            let ui = editor::ui_mut(st, field);
            ui.uploading = ui.uploading.saturating_sub(1);
            match res {
                Ok(file) => {
                    editor::insert_reference(editor::text_mut(st, field), &file.blob, &file.name, &file.mime);
                    if attached {
                        st.next_detail.set(0.0);
                        st.next_poll.set(0.0);
                    } else if let Some(draft) = st.draft.as_mut().or(st.parked.as_mut()) {
                        draft.files.push(file);
                    }
                }
                Err(wire) => crate::status_toast::failed_wire(s, opencode_i18n::t!("board.action.failed"), &wire),
            }
            true
        }
        BgResult::Saved { res } => {
            match res {
                Ok(Some(path)) => crate::open_in::reveal_abs(s, path.to_string_lossy().into_owned()),
                Ok(None) => {}
                Err(message) => {
                    let wire = WireError::new("WRITE", "attachment", opencode_kit::wire_error::WireKind::Shape(message));
                    crate::status_toast::failed_wire(s, opencode_i18n::t!("board.action.failed"), &wire);
                }
            }
            true
        }
    }
}

fn mutate(
    s: &mut App,
    id: Option<String>,
    run: impl FnOnce(Server) -> opencode_kit::async_task::BoxFuture<'static, Result<(), WireError>>,
    tx: &mut Tx,
) {
    let Some(server) = server(s) else { return };
    let fut = run(server);
    let back = id.clone();
    if spawn(s, "board-action", Box::pin(async move { BgResult::Done { id: back, res: fut.await } }))
        && let Some(id) = id
    {
        s.kernel.slots.get_mut(&BOARD_STATE).busy.push(id);
    }
    tx.instant();
}

pub fn create(s: &mut App, draft: Draft, title: String, description: String, tx: &mut Tx) {
    mutate(
        s,
        None,
        move |server| {
            Box::pin(async move {
                // The description's files are attached before an agent writes from them.
                let later = draft.describe && !draft.files.is_empty();
                let task = server.create_task(&draft.directory, &title, &description, draft.kind, draft.model.as_ref(), draft.describe && !later).await?;
                let Some(task) = task else { return Ok(()) };
                for file in &draft.files {
                    server.attach_blob(&task.id, &file.blob, &file.name, &file.mime).await?;
                }
                if later {
                    server.describe_task(&task.id).await?;
                }
                Ok(())
            })
        },
        tx,
    );
}

pub fn act(s: &mut App, id: &str, action: TaskAction, tx: &mut Tx) {
    start(s, id, action, None, tx);
}

/// Start or retry a task. `run` is `orchestrated` or `direct` on the first start; a retry keeps the run already stored.
pub fn start(s: &mut App, id: &str, action: TaskAction, run: Option<&'static str>, tx: &mut Tx) {
    let task = id.to_owned();
    mutate(s, Some(id.to_owned()), move |server| Box::pin(async move { server.task_action_run(&task, action, run).await.map(|_| ()) }), tx);
}

pub fn delete(s: &mut App, id: &str, tx: &mut Tx) {
    let task = id.to_owned();
    mutate(s, Some(id.to_owned()), move |server| Box::pin(async move { server.delete_task(&task).await }), tx);
}

/// A new title or description, the task's model (`Some(None)` goes back to the board's), and the
/// task's kind (`Some(None)` clears it).
pub fn update(
    s: &mut App,
    id: &str,
    title: Option<String>,
    body: Option<String>,
    model: Option<Option<ModelRef>>,
    kind: Option<Option<TaskKind>>,
    tx: &mut Tx,
) {
    let task = id.to_owned();
    mutate(
        s,
        Some(id.to_owned()),
        move |server| {
            Box::pin(async move {
                let model = model.as_ref().map(Option::as_ref);
                server.update_task(&task, title.as_deref(), body.as_deref(), model, kind).await.map(|_| ())
            })
        },
        tx,
    );
}

pub fn describe(s: &mut App, id: &str, tx: &mut Tx) {
    let task = id.to_owned();
    mutate(s, Some(id.to_owned()), move |server| Box::pin(async move { server.describe_task(&task).await.map(|_| ()) }), tx);
}

pub fn comment(s: &mut App, id: &str, body: String, tx: &mut Tx) {
    let task = id.to_owned();
    mutate(s, None, move |server| Box::pin(async move { server.add_task_comment(&task, &body).await }), tx);
}

pub fn delete_comment(s: &mut App, id: &str, comment: &str, tx: &mut Tx) {
    let (task, comment) = (id.to_owned(), comment.to_owned());
    mutate(s, None, move |server| Box::pin(async move { server.delete_task_comment(&task, &comment).await }), tx);
}

pub fn delete_attachment(s: &mut App, id: &str, attachment: &str, tx: &mut Tx) {
    let (task, attachment) = (id.to_owned(), attachment.to_owned());
    mutate(s, None, move |server| Box::pin(async move { server.delete_task_attachment(&task, &attachment).await }), tx);
}

/// Reads a picked file off the UI thread, uploads it and attaches it to task `id`.
pub fn attach(s: &mut App, id: &str, handle: rune::FileHandle, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    let task = id.to_owned();
    let started = spawn(s, "board-attach", Box::pin(async move {
        let res = match read_handle(&handle).await {
            Ok((name, bytes)) => server.attach_task_file(&task, &name, mime_of(&name), bytes).await,
            Err(e) => Err(e),
        };
        BgResult::Uploaded { res }
    }));
    if started && let Some(detail) = s.kernel.slots.get_mut(&BOARD_STATE).detail.as_mut() {
        detail.uploading += 1;
    }
    tx.instant();
}

/// Uploads a file from an editor: attached to the open task at once, or kept for the new task.
pub fn upload(s: &mut App, field: Field, payload: Payload, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    let task = match field {
        Field::New => None,
        Field::Edit | Field::Comment => match s.kernel.slots.get(&BOARD_STATE).detail.as_ref() {
            Some(detail) => Some(detail.id.clone()),
            None => return,
        },
    };
    let attached = task.is_some();
    let started = spawn(s, "board-upload", Box::pin(async move {
        let read = match payload {
            Payload::File(handle) => read_handle(&handle).await,
            Payload::Bytes { name, bytes } => Ok((name, bytes)),
        };
        let res = async {
            let (name, bytes) = read?;
            let mime = mime_of(&name).to_owned();
            let blob = server.upload_blob(&name, bytes).await?;
            if let Some(task) = &task {
                server.attach_blob(task, &blob, &name, &mime).await?;
            }
            Ok(PendingFile { blob, name, mime })
        }
        .await;
        BgResult::Inserted { field, attached, res }
    }));
    if started {
        editor::ui_mut(s.kernel.slots.get_mut(&BOARD_STATE), field).uploading += 1;
    }
    tx.instant();
}

/// Downloads blob `blob` and writes it where the Save dialog chose (a file, or a browser download).
pub fn download(s: &mut App, blob: String, target: rune::FileHandle, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    spawn(s, "board-download", Box::pin(async move {
        let res = match server.blob_bytes(&blob).await {
            Ok(bytes) => target.write(&bytes).await.map(|()| target.path().map(PathBuf::from)).map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        BgResult::Saved { res }
    }));
    tx.instant();
}

/// Saves the changed board settings (`Task.SettingsInput` fields).
pub fn save_settings(s: &mut App, changes: Value, tx: &mut Tx) {
    let Some(server) = server(s) else { return };
    if spawn(s, "board-settings-save", Box::pin(async move { BgResult::Settings { res: server.update_board_settings(changes).await } })) {
        s.kernel.slots.get_mut(&BOARD_STATE).settings.saving = true;
    }
    tx.instant();
}

/// The file's type from its extension, for the attachment's label and the agents that read it.
fn mime_of(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "csv" => "text/csv",
        "md" | "markdown" => "text/markdown",
        "html" | "htm" => "text/html",
        "txt" | "log" => "text/plain",
        "zip" => "application/zip",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}
