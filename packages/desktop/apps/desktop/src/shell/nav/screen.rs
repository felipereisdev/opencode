//! Which screen of a surface shows. The Board and the Wiki are one [`Route`] each, with their
//! screens in their own state; a page's history (`history.rs`) and its address (`address.rs`)
//! name them, so the browser's Back goes from a task to the board instead of out of the board.

use rune::Tx;

use crate::surfaces::{board, wiki};
use crate::{App, Route};

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Screen {
    /// A route with no screens of its own.
    #[default]
    Whole,
    Board(board::screen::Screen),
    Wiki(wiki::screen::Place),
}

impl Screen {
    pub fn of(s: &App) -> Screen {
        match *s.route {
            Route::Board => Screen::Board(board::screen::current(s)),
            Route::Wiki => Screen::Wiki(wiki::screen::current(s)),
            Route::Home | Route::Automations | Route::Projects | Route::Session { .. } | Route::Draft(_) => Screen::Whole,
        }
    }

    /// The same history entry, whichever tab or project its list shows.
    pub fn same(&self, other: &Screen) -> bool {
        match (self, other) {
            (Screen::Wiki(a), Screen::Wiki(b)) => a.same(b),
            _ => self == other,
        }
    }

    /// How many screens it is away from the surface's own.
    pub fn depth(&self) -> u8 {
        match self {
            Screen::Whole => 0,
            Screen::Board(screen) => screen.depth(),
            Screen::Wiki(place) => place.screen.depth(),
        }
    }

    /// Opens the screen on the route that shows it.
    pub fn show(&self, s: &mut App) {
        match self {
            Screen::Whole => {}
            Screen::Board(screen) => board::screen::show(s, screen),
            Screen::Wiki(place) => wiki::screen::show(s, place),
        }
    }

    /// [`Screen::show`], keeping the place of the list it leaves or comes back to.
    pub fn visit(&self, s: &mut App, tx: &mut Tx) {
        match self {
            Screen::Whole => {}
            Screen::Board(screen) => board::screen::visit(s, screen, tx),
            Screen::Wiki(place) => wiki::screen::visit(s, place, tx),
        }
    }
}
