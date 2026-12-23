//! The session deletes sent and not answered yet, over every window and server. An undo toast can
//! hold a delete back until the app quits, and a process that ends right after sending it drops
//! the request: the server cancels it and the session is back at the next launch. Quitting waits
//! for them here.

use std::sync::{Mutex, PoisonError};

static OPEN: Mutex<usize> = Mutex::new(0);
#[cfg(not(target_arch = "wasm32"))]
static ANSWERED: std::sync::Condvar = std::sync::Condvar::new();

/// A session's delete, open from here until it's dropped: answered, or never sent.
pub struct SessionDelete {
    session: String,
}

impl SessionDelete {
    pub fn new(session: String) -> Self {
        *OPEN.lock().unwrap_or_else(PoisonError::into_inner) += 1;
        Self { session }
    }

    pub fn session(&self) -> &str {
        &self.session
    }
}

impl Drop for SessionDelete {
    fn drop(&mut self) {
        *OPEN.lock().unwrap_or_else(PoisonError::into_inner) -= 1;
        #[cfg(not(target_arch = "wasm32"))]
        ANSWERED.notify_all();
    }
}

/// Blocks until no delete is open, at most `limit`. Whether none is left.
#[cfg(not(target_arch = "wasm32"))]
pub fn wait_for_deletes(limit: std::time::Duration) -> bool {
    let open = OPEN.lock().unwrap_or_else(PoisonError::into_inner);
    let (open, _) = ANSWERED.wait_timeout_while(open, limit, |open| *open > 0).unwrap_or_else(PoisonError::into_inner);
    *open == 0
}
