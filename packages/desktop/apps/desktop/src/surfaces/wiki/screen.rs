//! The wiki's screens, for a page's history: the list, a page, its editor and earlier versions, a
//! new page and the deleted ones. The browser's Back leaves an editor's text behind for Forward to
//! bring back; the editor's own Cancel still drops it.

use opencode_feature_projects::registered_with;
use rune::Tx;

use super::{Event, Form, Mode, Tab, Versions, WIKI_STATE, state};
use crate::App;
use crate::surfaces::compact;

#[derive(Clone, Debug, PartialEq)]
pub enum Screen {
    /// The surface's own screen, on either tab; `shown` is the page a wide window has beside the
    /// list, `None` where the list shows alone.
    List { tab: Tab, shown: Option<String> },
    Page(String),
    Edit(String),
    Versions(String),
    New,
    Deleted,
}

impl Screen {
    pub fn depth(&self) -> u8 {
        match self {
            Screen::List { .. } => 0,
            Screen::Page(_) | Screen::Deleted => 1,
            Screen::Edit(_) | Screen::Versions(_) | Screen::New => 2,
        }
    }

    pub fn page(&self) -> Option<&str> {
        match self {
            Screen::Page(slug) | Screen::Edit(slug) | Screen::Versions(slug) => Some(slug),
            Screen::List { .. } | Screen::New | Screen::Deleted => None,
        }
    }
}

/// A screen, and the project whose wiki it is of, once one is known.
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub project: Option<String>,
    pub screen: Screen,
}

impl Place {
    /// The list, or page `slug`.
    pub fn at(project: Option<String>, slug: Option<String>) -> Place {
        Place { project, screen: slug.map_or(Screen::List { tab: Tab::Pages, shown: None }, Screen::Page) }
    }

    /// The same history entry: the list whatever it lists, and in a wide window the page beside it
    /// picked from it.
    pub fn same(&self, other: &Place) -> bool {
        match (&self.screen, &other.screen) {
            (Screen::List { .. }, Screen::List { .. }) => true,
            (Screen::List { tab: Tab::Pages, shown: Some(slug) }, Screen::Page(page)) | (Screen::Page(page), Screen::List { tab: Tab::Pages, shown: Some(slug) }) => {
                slug == page && self.project == other.project
            }
            _ => self == other,
        }
    }
}

pub fn current(s: &App) -> Place {
    let st = s.kernel.slots.untracked(&WIKI_STATE);
    let list = || Screen::List { tab: st.tab, shown: st.selected.clone().filter(|_| !compact::on(s)) };
    let of = |screen: fn(String) -> Screen| st.selected.clone().map_or_else(list, screen);
    let screen = match (st.tab, st.mode) {
        (Tab::Proposals, _) | (Tab::Pages, Mode::List) => list(),
        (Tab::Pages, Mode::Page) => of(Screen::Page),
        (Tab::Pages, Mode::Edit) => of(Screen::Edit),
        (Tab::Pages, Mode::History) => of(Screen::Versions),
        (Tab::Pages, Mode::New) => Screen::New,
        (Tab::Pages, Mode::Deleted) => Screen::Deleted,
    };
    Place { project: st.project.clone(), screen }
}

/// Opens `place`; an editor whose text is gone opens as its page.
pub fn show(s: &mut App, place: &Place) {
    let server = crate::servers::runtime::active(s).clone();
    // An address may name one of the project's repositories.
    let project = place.project.as_ref().map(|id| registered_with(s, id).map_or_else(|| id.clone(), |r| r.id.clone()));
    let st = state(s);
    if project.is_some() && st.project != project {
        st.project = project;
        st.server = Some(server);
        st.forget();
    }
    st.form.error = None;
    // A save still on its way is no longer this screen's.
    st.form.saving = false;
    st.tab = match &place.screen {
        Screen::List { tab, .. } => *tab,
        _ => Tab::Pages,
    };
    if let Screen::List { shown: Some(slug), .. } | Screen::Page(slug) | Screen::Edit(slug) | Screen::Versions(slug) = &place.screen {
        st.pick(slug);
    }
    let event = match &place.screen {
        Screen::List { .. } => Event::Dropped,
        Screen::Edit(slug) if st.form.slug_of == *slug => Event::EditPressed,
        Screen::Page(_) | Screen::Edit(_) => Event::Picked,
        Screen::Versions(_) => {
            st.versions = Versions::Unread;
            Event::HistoryPressed
        }
        Screen::New => {
            // The fields are another page's edit.
            if !st.form.slug_of.is_empty() {
                st.form = Form::default();
            }
            Event::NewPressed
        }
        Screen::Deleted => Event::DeletedPressed,
    };
    st.mode = st.mode.step(event);
    if st.confirm_delete.take().is_some() {
        opencode_kernel::AppOverlays::on_overlay_closed(s, super::DELETE_OVERLAY_ID);
    }
}

/// [`show`], keeping how far down a phone's list stood.
pub fn visit(s: &mut App, place: &Place, tx: &mut Tx) {
    super::leave_list(s, tx);
    show(s, place);
    super::return_to_list(s, tx);
}
