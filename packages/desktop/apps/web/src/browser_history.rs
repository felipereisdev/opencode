//! The browser's history follows the app's (`apps/desktop/src/shell/nav/history.rs`, Desktop's titlebar history): every
//! place the app goes is a browser entry with its own address (`?session=<id>`, `?board=<task>`,
//! `apps/desktop/src/shell/nav/address.rs`), so Back and Forward, a reload and a pasted address go
//! where a web app's would.
//!
//! Each browser entry's state is how many entries of the app's came before it. An entry from
//! before the page last loaded (a phone drops a page in the background) is known by its address.

use std::cell::RefCell;
use std::collections::BTreeMap;

use opencode_desktop::{App, web_api};
use wasm_bindgen::{JsCast, prelude::*};

thread_local! {
    static SEEN: RefCell<Option<Seen>> = const { RefCell::new(None) };
}

/// A browser entry this page wrote or came to: the app's entry it stands for (`web_api::nav_current`)
/// and its address.
struct Entry {
    place: u64,
    url: String,
}

/// Whether the browser is on the entry [`Seen::at`] says.
#[derive(Clone, Copy, PartialEq)]
enum Walk {
    Still,
    /// `history.go` is on its way to this entry; its `popstate` says when it is there.
    Going(usize),
}

struct Seen {
    /// The app history's revision last written to the browser's; `None` to look again.
    revision: Option<u64>,
    at: usize,
    walk: Walk,
    entries: BTreeMap<usize, Entry>,
}

impl Seen {
    /// The entry for `place` nearest to the one the browser is on.
    fn find(&self, place: u64) -> Option<usize> {
        self.entries.iter().filter(|(_, e)| e.place == place).map(|(pos, _)| *pos).min_by_key(|pos| pos.abs_diff(self.at))
    }

    /// The browser went to entry `pos` by itself: what the app does about it.
    fn arrived(&mut self, s: &App, pos: usize) -> Arrival {
        let from = std::mem::replace(&mut self.at, pos);
        self.revision = None;
        if std::mem::replace(&mut self.walk, Walk::Still) == Walk::Going(pos) {
            return Arrival::Stay;
        }
        let forward = pos > from;
        let open = |e: &Entry| web_api::nav_has(s, e.place).then_some(Arrival::Open(e.place));
        match self.entries.get(&pos) {
            None => Arrival::Read { forward },
            // The place of a closed tab, say, is passed over; past the last there's nowhere to go.
            Some(_) if forward => self.entries.range(pos..).find_map(|(_, e)| open(e)).unwrap_or(Arrival::Stay),
            Some(_) => self.entries.range(..=pos).rev().find_map(|(_, e)| open(e)).unwrap_or(Arrival::Stay),
        }
    }
}

enum Arrival {
    /// The app stays where it is, and [`sync`] brings the browser back to it.
    Stay,
    /// The app's entry to open.
    Open(u64),
    /// An entry from before the page loaded: open the place its address names.
    Read { forward: bool },
}

/// After each poll: a move the app made since becomes the browser's too. A new place is a new
/// entry; Back and Forward from the app's own keys, and closing a screen, move the browser to the
/// entry the app went to. A poll that finds the app where it was reads nothing of the page.
pub(crate) fn sync(s: &mut App) {
    let revision = web_api::nav_revision(s);
    SEEN.with_borrow_mut(|slot| {
        if slot.as_ref().is_some_and(|seen| seen.revision == Some(revision) || seen.walk != Walk::Still) {
            return;
        }
        let Some(place) = web_api::nav_current(s) else { return };
        let Some(history) = web_sys::window().and_then(|w| w.history().ok()) else { return };
        let url = address(s);
        let seen = slot.get_or_insert_with(|| Seen {
            revision: None,
            // A reload stays on its entry, with the others around it.
            at: history.state().ok().and_then(|state| state.as_f64()).map_or(0, |pos| pos as usize),
            walk: Walk::Still,
            entries: BTreeMap::new(),
        });
        seen.revision = Some(revision);
        match seen.find(place) {
            Some(pos) if pos != seen.at => {
                seen.walk = Walk::Going(pos);
                drop(history.go_with_delta(pos as i32 - seen.at as i32));
            }
            Some(pos) if seen.entries[&pos].url == url => {}
            None if seen.entries.get(&seen.at).is_some_and(|e| web_api::nav_has(s, e.place)) => {
                seen.at += 1;
                // The browser drops what was ahead too.
                seen.entries.split_off(&seen.at);
                drop(history.push_state_with_url(&JsValue::from(seen.at as u32), "", Some(&url)));
                seen.entries.insert(seen.at, Entry { place, url });
            }
            // The entry's place moved on (a Settings page), or is gone from the app.
            Some(_) | None => {
                drop(history.replace_state_with_url(&JsValue::from(seen.at as u32), "", Some(&url)));
                seen.entries.insert(seen.at, Entry { place, url });
            }
        }
    });
}

/// The browser's Back and Forward open the entry's place in the app.
pub(crate) fn listen(handle: rune::AppHandle<App>) {
    let Some(window) = web_sys::window() else { return };
    let on_pop = Closure::<dyn FnMut(web_sys::PopStateEvent)>::new(move |event: web_sys::PopStateEvent| {
        let Some(pos) = event.state().as_f64().map(|pos| pos as usize) else { return };
        handle.update_if(move |s, tx| {
            let before = web_api::nav_revision(s);
            // The browser on its way back to the app's place is nobody's Back.
            let asked = SEEN.with_borrow(|slot| slot.as_ref().is_some_and(|seen| seen.walk == Walk::Still));
            let closed = asked && web_api::close_over(s, tx);
            let Some(arrival) = SEEN.with_borrow_mut(|slot| slot.as_mut().map(|seen| seen.arrived(s, pos))) else { return false };
            match arrival {
                // Back closed what was open over the page, and only that.
                _ if closed => {}
                Arrival::Stay => {}
                Arrival::Open(place) => {
                    web_api::navigate_to(s, place, tx);
                }
                Arrival::Read { forward } => {
                    let params = params();
                    web_api::navigate_beside(s, |key| params.as_ref()?.get(key), forward, tx);
                    if let Some(place) = web_api::nav_current(s) {
                        SEEN.with_borrow_mut(|slot| slot.as_mut().map(|seen| seen.entries.insert(pos, Entry { place, url: String::new() })));
                    }
                }
            }
            sync(s);
            closed || web_api::nav_revision(s) != before
        });
    });
    window.add_event_listener_with_callback("popstate", on_pop.as_ref().unchecked_ref()).ok();
    on_pop.forget();
}

/// Starts the app on the surface the page's address names, if any.
pub(crate) fn launch(s: &mut App) {
    let params = params();
    web_api::launch_at(s, |key| params.as_ref()?.get(key));
}

/// The query of the page's address.
fn params() -> Option<web_sys::UrlSearchParams> {
    let search = web_sys::window()?.location().search().ok()?;
    web_sys::UrlSearchParams::new_with_str(&search).ok()
}

/// The page's address for where the app is: its own query (the server and flags) with the
/// parameters naming the place, omitting a bare `?` when the query is empty and preserving
/// `location.hash`.
fn address(s: &App) -> String {
    let (Some(location), Some(params)) = (web_sys::window().map(|w| w.location()), params()) else { return String::new() };
    for key in web_api::ADDRESS_KEYS {
        params.delete(key);
    }
    for (key, value) in web_api::address_params(s) {
        params.set(key, &value);
    }
    let path = location.pathname().unwrap_or_default();
    let query = String::from(params.to_string());
    let hash = location.hash().unwrap_or_default();
    // Exact-size: the path, optional `?query`, and preserved `#hash`, in one allocation.
    if query.is_empty() {
        [path.as_str(), hash.as_str()].concat()
    } else {
        [path.as_str(), "?", query.as_str(), hash.as_str()].concat()
    }
}
