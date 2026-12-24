//! The query parameters a page's address names its place with: `?session=<id>`, `?board=<task>`,
//! `?wiki=<page>&project=<id>`, `?projects=`, `?automations=`, and `settings=` over any of them.

use super::history::Place;
use super::screen::Screen;
use crate::surfaces::{board, wiki};
use crate::{App, Route};

/// Every parameter [`params`] writes; the rest of a page's query is the page's own.
pub const KEYS: [&str; 7] = ["session", "board", "wiki", "project", "projects", "automations", "settings"];

/// The parameters naming where the app is.
pub fn params(s: &App) -> Vec<(&'static str, String)> {
    let place = Place::of(s);
    let mut out = match (&place.route, &place.screen) {
        (Route::Session { id, .. }, _) => vec![("session", id.clone())],
        (Route::Automations, _) => vec![("automations", String::new())],
        (Route::Projects, _) => vec![("projects", String::new())],
        (Route::Board, Screen::Board(screen)) => vec![("board", screen.task().unwrap_or_default().to_owned())],
        (Route::Wiki, Screen::Wiki(place)) => {
            let page = ("wiki", place.screen.page().unwrap_or_default().to_owned());
            std::iter::once(page).chain(place.project.clone().map(|id| ("project", id))).collect()
        }
        _ => Vec::new(),
    };
    if place.settings.is_some() {
        out.push(("settings", String::new()));
    }
    out
}

/// The place an address names, by its parameters: Home when it names none. An address names no
/// editor, so one that was open is its task or page.
pub fn place(s: &App, param: impl Fn(&str) -> Option<String>) -> Place {
    let named = |key: &str| param(key).filter(|value| !value.is_empty());
    let (route, screen) = if let Some(id) = named("session") {
        (Route::Session { id, server: crate::servers::runtime::active(s).clone() }, Screen::Whole)
    } else if param("board").is_some() {
        (Route::Board, Screen::Board(board::screen::Screen::at(named("board"))))
    } else if param("wiki").is_some() {
        (Route::Wiki, Screen::Wiki(wiki::screen::Place::at(named("project"), named("wiki"))))
    } else if param("projects").is_some() {
        (Route::Projects, Screen::Whole)
    } else if param("automations").is_some() {
        (Route::Automations, Screen::Whole)
    } else {
        (Route::Home, Screen::Whole)
    };
    let settings = param("settings").map(|_| s.kernel.slots.get(&crate::settings::SETTINGS_PAGES).page.clone());
    Place::new(route, screen, settings)
}
