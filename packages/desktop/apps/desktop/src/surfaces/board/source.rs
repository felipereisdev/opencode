//! Board polling and task actions against the active server, off the UI thread.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use opencode_kit::client::{TaskAction, TaskEndpoint};
use opencode_kit::model::{ModelRef, TaskInfo, TaskStatus};
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::WireError;
use rune::Tx;

use crate::{App, Route};

use super::BOARD_STATE;

/// Seconds between list requests while a task moves, and while every task waits.
const BUSY_INTERVAL: f64 = 1.5;
const IDLE_INTERVAL: f64 = 5.0;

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

pub enum BgResult {
    List { server: ServerKey, res: Result<TaskEndpoint<Vec<TaskInfo>>, String> },
    /// A create or action finished; `id` is the task it was for, if any.
    Done { id: Option<String>, res: Result<(), WireError> },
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

fn moving(tasks: &[TaskInfo]) -> bool {
    tasks.iter().any(|t| matches!(t.status, TaskStatus::Queued | TaskStatus::Running | TaskStatus::Publishing))
}

/// Applies finished requests, then lists the active server's tasks when the board is open and due.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let mut changed = false;
    if s.kernel.slots.untracked(&BOARD_STATE).has_results.swap(false, Ordering::AcqRel) {
        let drained = s.kernel.slots.untracked(&BOARD_STATE).results.lock().map(|mut q| std::mem::take(&mut *q));
        for msg in drained.unwrap_or_default() {
            changed |= apply(s, msg);
        }
    }
    if *s.route != Route::Board || s.settings_open() {
        return changed;
    }
    let active = crate::servers::runtime::active(s).clone();
    let st = s.kernel.slots.untracked(&BOARD_STATE);
    let switched = st.fetch.server().is_some_and(|k| !crate::servers::runtime::same_peer_key(k, &active));
    if matches!(st.fetch, Fetch::Pending { .. }) && !switched || now < st.next_poll.get() && !switched {
        return changed;
    }
    let Some(server) = crate::servers::runtime::live_server_for_key(s, &active) else { return changed };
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
        }
        st.fetch = Fetch::Pending { server: active };
        tx.instant();
        return true;
    }
    changed
}

fn apply(s: &mut App, msg: BgResult) -> bool {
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
            if let Err(wire) = res {
                crate::status_toast::failed_wire(s, opencode_i18n::t!("board.action.failed"), &wire);
            }
            true
        }
    }
}

fn mutate(
    s: &mut App,
    id: Option<String>,
    run: impl FnOnce(opencode_kit::client::Server) -> opencode_kit::async_task::BoxFuture<'static, Result<(), WireError>>,
    tx: &mut Tx,
) {
    let active = crate::servers::runtime::active(s).clone();
    let Some(server) = crate::servers::runtime::live_server_for_key(s, &active) else { return };
    let fut = run(server);
    let back = id.clone();
    if spawn(s, "board-action", Box::pin(async move { BgResult::Done { id: back, res: fut.await } }))
        && let Some(id) = id
    {
        s.kernel.slots.get_mut(&BOARD_STATE).busy.push(id);
    }
    tx.instant();
}

pub fn create(s: &mut App, directory: String, title: String, description: String, model: Option<ModelRef>, tx: &mut Tx) {
    mutate(
        s,
        None,
        move |server| {
            Box::pin(async move {
                let model = model.as_ref().map(|m| (m.provider.as_str(), m.id.as_str()));
                server.create_task(&directory, &title, &description, model).await.map(|_| ())
            })
        },
        tx,
    );
}

pub fn act(s: &mut App, id: &str, action: TaskAction, tx: &mut Tx) {
    let task = id.to_owned();
    mutate(s, Some(id.to_owned()), move |server| Box::pin(async move { server.task_action(&task, action).await.map(|_| ()) }), tx);
}

pub fn delete(s: &mut App, id: &str, tx: &mut Tx) {
    let task = id.to_owned();
    mutate(s, Some(id.to_owned()), move |server| Box::pin(async move { server.delete_task(&task).await }), tx);
}
