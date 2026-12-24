//! ⌘[ and ⌘] go back and forward through where you've been: Desktop's titlebar history
//! (`shell/titlebar/history.ts`). Every move to another page is an entry (a session, a subagent,
//! a new draft, Settings); a new move drops what was ahead. Back and forward open the
//! entry at once, with no animation. Closing a tab or deleting a session drops its entries.
//! Settings is one entry whose page follows the page shown (Desktop navigates between its pages
//! with `replace`), so going back into Settings reopens the page it was left on.
//!
//! In a browser the history is also the page's, which its own Back button steps through
//! (`apps/web/src/browser_history.rs`). There Home is an entry like the others, and so is each
//! screen of the Board and the Wiki; closing a screen returns to the entry it was opened from.

use crate::pickers::PickerHost as _;
use rune::{KeyEvent, MenuItem, Tx};

use super::screen::Screen;
use crate::keymap::Bind;
use crate::settings::pages::Page;
use crate::{App, Route};

const MAX: usize = 100;

/// Whether the history is a web page's.
const PAGE: bool = cfg!(target_arch = "wasm32");

/// One entry: the page, and the Settings page over it, if any.
#[derive(Clone, Debug)]
pub struct Place {
    /// Which entry it is, for as long as the history keeps it.
    id: u64,
    pub route: Route,
    /// The route's screen, in a web page.
    pub screen: Screen,
    pub settings: Option<Page>,
}

impl Place {
    pub fn new(route: Route, screen: Screen, settings: Option<Page>) -> Self {
        Self { id: 0, route, screen, settings }
    }

    /// Where the app is.
    pub fn of(s: &App) -> Self {
        let screen = if PAGE { Screen::of(s) } else { Screen::Whole };
        let settings = s.settings_open().then(|| s.kernel.slots.get(&crate::settings::SETTINGS_PAGES).page.clone());
        Self::new((*s.route).clone(), screen, settings)
    }

    /// Whether `other` is this very place, down to the tab of a list.
    fn is(&self, other: &Place) -> bool {
        self.route == other.route && self.screen == other.screen && self.settings == other.settings
    }

    /// Whether it was opened from `other`, or from a screen that was: Settings over it, a task
    /// over its board.
    fn is_inside(&self, other: &Place) -> bool {
        let depth = |p: &Place| (p.settings.is_some(), p.screen.depth());
        self.route == other.route && depth(self) > depth(other)
    }

    /// The same entry, whichever Settings page it shows.
    fn same(&self, other: &Place) -> bool {
        self.settings.is_some() && other.settings.is_some() || (self.route == other.route && self.screen.same(&other.screen) && self.settings == other.settings)
    }

    fn is_home(&self) -> bool {
        self.route == Route::Home && self.settings.is_none()
    }
}

#[derive(Default)]
pub struct History {
    stack: Vec<Place>,
    cursor: Cursor,
    /// The last entry's `id`.
    last_id: u64,
    /// Counts the changes.
    revision: u64,
}

/// `shell/titlebar/history-machine.ts` at e85035a36c. While traversing, repeated
/// Back/Forward steps from the target; a failed navigation stays at the source.
enum Cursor { Idle(usize), Traversing { source: usize, target: usize } }

impl Default for Cursor { fn default() -> Self { Self::Idle(0) } }

enum Event { Location(Place), Back(Option<Place>), Forward, #[cfg(target_arch = "wasm32")] To(usize) }

impl History {
    /// Approximate heap bytes owned by the navigation history stack, deduplicating shared
    /// `ServerKey` strings against `seen_bytes`.
    #[cfg(feature = "perf-monitor")]
    pub(crate) fn estimated_bytes(&self, seen_bytes: &mut std::collections::HashSet<usize>) -> usize {
        let mut total = self.stack.capacity().saturating_mul(size_of::<Place>());
        for place in &self.stack {
            match &place.route {
                Route::Session { id, server } => {
                    total = total.saturating_add(id.capacity());
                    if !server.0.is_empty()
                        && seen_bytes.insert(std::sync::Arc::as_ptr(&server.0).cast::<()>().addr())
                    {
                        total = total.saturating_add(server.0.len());
                    }
                }
                Route::Draft(id) => total = total.saturating_add(id.capacity()),
                Route::Home | Route::Automations | Route::Board | Route::Projects | Route::Wiki => {}
            }
        }
        total
    }

    pub fn places(&self) -> Vec<Place> {
        self.stack.clone()
    }

    pub fn index(&self) -> usize {
        match self.cursor { Cursor::Idle(i) => i, Cursor::Traversing { target, .. } => target }
    }

    #[cfg(target_arch = "wasm32")]
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// The current entry's id; `None` before the first.
    #[cfg(target_arch = "wasm32")]
    pub fn current(&self) -> Option<u64> {
        self.stack.get(self.index()).map(|p| p.id)
    }

    #[cfg(target_arch = "wasm32")]
    fn position(&self, id: u64) -> Option<usize> {
        self.stack.iter().position(|p| p.id == id)
    }

    #[cfg(target_arch = "wasm32")]
    pub fn has(&self, id: u64) -> bool {
        self.position(id).is_some()
    }

    fn numbered(&mut self, place: Place) -> Place {
        self.last_id += 1;
        Place { id: self.last_id, ..place }
    }

    fn push(&mut self, place: Place) {
        let place = self.numbered(place);
        self.stack.push(place);
    }

    /// Moves entry `i` on to `now`, in place.
    fn put(&mut self, i: usize, now: Place) {
        self.stack[i] = Place { id: self.stack[i].id, ..now };
    }

    /// The entry that closing the current one for `now` returns to: the one it was opened from,
    /// else (an address opened straight on a task) the one that becomes it.
    fn outer(&self, index: usize, now: &Place) -> Option<usize> {
        if !self.stack[index].is_inside(now) {
            return None;
        }
        let first = self.stack[..index].iter().rposition(|p| !p.is_inside(now)).map_or(0, |i| i + 1);
        Some(first.checked_sub(1).filter(|&i| self.stack[i].same(now)).unwrap_or(first))
    }

    /// Whether `observe` would leave the history as it is: the app is where the current entry says.
    fn holds(&self, now: &Place) -> bool {
        matches!(self.cursor, Cursor::Idle(i) if self.stack.get(i).is_some_and(|cur| cur.is(now)))
    }

    /// Whether `Route::Home` with Settings closed must still be observed (leaving a Settings
    /// entry or settling a traversal to Home or away from Settings).
    fn tracks_home(&self) -> bool {
        if self.stack.get(self.index()).is_some_and(|p| p.settings.is_some()) {
            return true;
        }
        matches!(
            self.cursor,
            Cursor::Traversing { source, target }
                if self.stack.get(target).is_some_and(Place::is_home)
                    || self.stack.get(source).is_some_and(|p| p.settings.is_some())
        )
    }

    /// Where the app is now.
    fn observe(&mut self, now: Place) {
        if let Cursor::Traversing { source, target } = self.cursor {
            let resolved = if self.stack.get(target).is_some_and(|p| p.same(&now)) { target } else { source };
            self.cursor = Cursor::Idle(resolved.min(self.stack.len().saturating_sub(1)));
        }
        if self.stack.is_empty() {
            if PAGE || !now.is_home() {
                self.push(now);
            }
            self.cursor = Cursor::Idle(0);
            return;
        }
        let index = self.index().min(self.stack.len() - 1);
        if self.stack[index].same(&now) {
            self.put(index, now);
            return;
        }
        if PAGE {
            if let Some(outer) = self.outer(index, &now) {
                if !self.stack[outer].same(&now) {
                    self.stack.truncate(outer + 1);
                }
                self.put(outer, now);
                self.cursor = Cursor::Idle(outer);
                return;
            }
        } else if now.is_home() {
            // Landing on Home without settling a traversal to a stored Home entry never records
            // Home; when leaving Settings over Home, drop it and any trailing Home placeholder.
            if self.stack[index].settings.is_some() && self.stack[index].route == Route::Home {
                self.stack.truncate(index);
                while self.stack.last().is_some_and(Place::is_home) {
                    self.stack.pop();
                }
                self.cursor = Cursor::Idle(self.stack.len().saturating_sub(1));
            }
            return;
        }
        self.stack.truncate(index + 1);
        while !PAGE && self.stack.last().is_some_and(Place::is_home) {
            self.stack.pop();
        }
        self.push(now);
        if self.stack.len() > MAX {
            self.stack.remove(0);
        }
        self.cursor = Cursor::Idle(self.stack.len() - 1);
    }

    /// The traversal's target opened as `now`: another screen when the entry's own is gone (an
    /// editor saved since), which the entry becomes.
    fn land(&mut self, now: Place) {
        let Cursor::Traversing { target, .. } = self.cursor else { return };
        if self.stack.get(target).is_some_and(|p| p.route == now.route && p.settings == now.settings) {
            self.put(target, now);
            self.cursor = Cursor::Idle(target);
            self.forget(|_| false);
        }
    }

    /// Adds `place` before the current entry, or after it, without dropping what was ahead.
    #[cfg(target_arch = "wasm32")]
    fn insert(&mut self, place: Place, forward: bool) -> u64 {
        let place = self.numbered(place);
        let at = (self.index() + usize::from(forward)).min(self.stack.len());
        self.stack.insert(at, place);
        self.cursor = Cursor::Idle((self.index() + usize::from(!forward)).min(self.stack.len() - 1));
        self.last_id
    }

    fn step(&mut self, event: Event) -> Option<Place> {
        self.revision += 1;
        let mut source = match self.cursor { Cursor::Idle(i) | Cursor::Traversing { source: i, .. } => i };
        let target = match event {
            Event::Location(now) => { self.observe(now); return None; }
            Event::Forward => self.index() + 1,
            #[cfg(target_arch = "wasm32")]
            Event::To(i) => i,
            Event::Back(None) => self.index().checked_sub(1)?,
            Event::Back(Some(to)) if self.stack.is_empty() => {
                self.push(to);
                self.cursor = Cursor::Traversing { source: 0, target: 0 };
                return self.stack.first().cloned();
            }
            Event::Back(Some(to)) => match self.index().checked_sub(1) {
                Some(i) => { self.put(i, to); i }
                None => { let to = self.numbered(to); self.stack.insert(0, to); source += 1; 0 }
            },
        };
        let to = self.stack.get(target)?.clone();
        self.cursor = Cursor::Traversing { source, target };
        Some(to)
    }

    /// Drops the entries `gone` picks, and the repeats that leaves side by side.
    pub fn forget(&mut self, gone: impl Fn(&Place) -> bool) {
        self.revision += 1;
        let mut kept: Vec<Place> = Vec::new();
        let mut index = 0;
        for (i, place) in std::mem::take(&mut self.stack).into_iter().enumerate() {
            if gone(&place) {
                continue;
            }
            if !kept.last().is_some_and(|k| k.same(&place)) {
                kept.push(place);
            }
            if i <= self.index() {
                index = kept.len() - 1;
            }
        }
        self.stack = kept;
        self.cursor = Cursor::Idle(index);
    }
}

/// `forward` for ⌘], `false` for ⌘[. Desktop reads `{` and `}` as the brackets, and a layout
/// that types no ASCII there falls back to the physical key via `Bind::matches_tx`
/// (`packages/app/src/shell/commands/keymap.ts`, `opencode#66179`).
pub fn bracket(ev: &KeyEvent, tx: &Tx) -> Option<bool> {
    // Desktop's mod+[ has no Shift, and ⇧⌘[ is the side panel's previous tab: the keybind's
    // match lets Shift through on punctuation, so Back must say no to it itself.
    if ev.mods.shift {
        return None;
    }
    [(Bind::GoBack, false), (Bind::GoForward, true)]
        .into_iter()
        .find(|(b, _)| b.matches_tx(ev, tx))
        .map(|(_, forward)| forward)
}

impl App {
    /// Notes where the app is, so a move made since the last look joins the history.
    pub fn sync_history(&mut self) {
        if *self.route == Route::Home && !self.settings_open() {
            // A page's Home is a place once it shows; before, `resolve_landing` is about to leave it.
            let skip = if PAGE { !*self.gestures.home_open } else { !self.nav.tracks_home() };
            if skip {
                return;
            }
        }
        let now = Place::of(self);
        // Every poll comes here: the history is written only when the app moved.
        if !self.nav.holds(&now) && (self.opening.is_none() || matches!(self.nav.cursor, Cursor::Idle(_))) {
            self.nav.step(Event::Location(now));
        }
    }

    /// Opens the entry before (or after) this one. False when there's nowhere to go.
    pub fn navigate(&mut self, forward: bool, tx: &mut Tx) -> bool {
        self.sync_history();
        let dest = if !forward && self.settings_open() {
            (self.nav.index() == 0 && *self.route == Route::Home)
                .then(|| Place::new(Route::Home, Screen::Whole, None))
        } else {
            None
        };
        let Some(to) = self.nav.step(if forward { Event::Forward } else { Event::Back(dest) }) else { return false };
        self.arrive(to, tx);
        true
    }

    /// Opens entry `id`. False when the history has it no more.
    #[cfg(target_arch = "wasm32")]
    pub fn navigate_to(&mut self, id: u64, tx: &mut Tx) -> bool {
        self.sync_history();
        let Some(i) = self.nav.position(id) else { return false };
        if i == self.nav.index() {
            return true;
        }
        let Some(to) = self.nav.step(Event::To(i)) else { return false };
        self.arrive(to, tx);
        true
    }

    /// Opens `place`, which an entry of the browser's from before this page loaded names, as the
    /// entry before the current one or after it.
    #[cfg(target_arch = "wasm32")]
    pub fn navigate_beside(&mut self, place: Place, forward: bool, tx: &mut Tx) {
        self.sync_history();
        let id = self.nav.insert(place, forward);
        self.navigate_to(id, tx);
    }

    fn arrive(&mut self, to: Place, tx: &mut Tx) {
        tx.instant();
        self.cancel_open(tx);
        self.close_picker(false);
        match to.route {
            Route::Session { id, server } => {
                crate::servers::runtime::switch(self, &server);
                self.open(&id, tx);
            }
            route => {
                if PAGE && route == Route::Home {
                    *self.gestures.home_open = true;
                }
                *self.route = route;
                crate::surfaces::split::on_navigation(self);
            }
        }
        to.screen.visit(self, tx);
        match (to.settings, self.settings_open()) {
            (Some(page), _) => {
                tx.scroll_to_instant("settings", 0.0, 0.0);
                self.open_settings_at(page);
            }
            (None, true) => self.close_settings(),
            (None, false) => {}
        }
        session_view::jump::settle(self, tx);
        if PAGE && self.opening.is_none() {
            let now = Place::of(self);
            self.nav.land(now);
        }
    }

    /// A tab is closed or sessions are deleted: their pages on the active server leave the history.
    pub fn forget_history(&mut self, gone: impl Fn(&App, &str) -> bool) {
        self.sync_history();
        let active = crate::servers::runtime::active(self).clone();
        let ids: Vec<String> = self
            .nav
            .stack
            .iter()
            .filter_map(|p| match &p.route {
                Route::Session { id, server } if *server == active && gone(self, id) => Some(id.clone()),
                _ => None,
            })
            .collect();
        self.nav.forget(|p| matches!(&p.route, Route::Session { id, server } if *server == active && ids.contains(id)));
    }
}

/// The Go menu's Back and Forward (`keys_first`, so focused fields, modals and `on_key` see
/// ⌘[ and ⌘] before the menu item).
pub fn menu_items() -> Vec<MenuItem<App>> {
    use crate::menubar::keyed;
    vec![
        keyed(MenuItem::new(opencode_i18n::t!("desktop.menu.back"), |s: &mut App, tx: &mut Tx| {
            s.navigate(false, tx);
        }).id("Go/Back").menu("Go"), Bind::GoBack)
        .keys_first(),
        keyed(MenuItem::new(opencode_i18n::t!("desktop.menu.forward"), |s: &mut App, tx: &mut Tx| {
            s.navigate(true, tx);
        }).id("Go/Forward").menu("Go"), Bind::GoForward)
        .keys_first(),
    ]
}
