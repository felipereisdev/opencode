//! The Projects page: each registered project with its repositories, their folders and the branch
//! tasks start from. A project opens its form; removing one asks first.

use opencode_i18n::t;
use opencode_kit::model::{GitHostConnection, ProjectRepository, RegisteredProject, RegisteredRepository};
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Align, Cursor, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Loader};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::board::{BOARD_STATE, git_hosts};
use crate::surfaces::compact;

use super::source::Fetch;
use super::{PROJECTS_STATE, State};

const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0).tracking(-0.04);
const COUNT: TextStyle = TextStyle::new(12.0, 500.0).lh(16.0);
const NAME: TextStyle = TextStyle::new(14.0, 560.0).lh(20.0).tracking(-0.04);
const HINT: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const REPOSITORY: TextStyle = TextStyle::new(13.0, 500.0).lh(18.0).tracking(-0.04);
const MONO: TextStyle = TextStyle::new(12.0, 440.0).lh(18.0).mono();
const RADIUS: f32 = 8.0;
/// The widest the list gets: a folder's path still reads as one line.
const MEASURE: f32 = 860.0;

/// The connections saved on the server, Jira's included, as far as they were read.
pub(super) fn hosts(s: &App) -> &[GitHostConnection] {
    if let git_hosts::Load::Loaded(hosts) = &s.kernel.slots.get(&BOARD_STATE).settings.git_hosts.load { hosts } else { &[] }
}

pub fn page(s: &App, p: &Pal) -> El {
    let st = s.kernel.slots.get(&PROJECTS_STATE);
    let narrow = compact::on(s);
    let body = match &st.fetch {
        Fetch::Loaded if st.projects.is_empty() => notice(p, t!("projects.empty.title"), Some(t!("projects.empty.description")), narrow, true),
        Fetch::Loaded => list(s, p, st, narrow),
        Fetch::Idle | Fetch::Pending => notice(p, t!("projects.loading"), None, narrow, false),
        Fetch::Unsupported => notice(p, t!("projects.unsupported"), None, narrow, false),
        Fetch::Failed(reason) => notice(p, t!("projects.loadFailed"), Some(reason), narrow, false),
    };
    let ready = st.fetch == Fetch::Loaded;
    let panel = col().key("projects-panel").w_full().h_full().min_h(0.0);
    if narrow {
        let title = compact::title(p, "projects-title", t!("projects.title"), true);
        let new = (ready && !st.projects.is_empty()).then(|| compact::icon_button(p, "projects-new", &ic::PLUS, t!("projects.new"), super::open_new));
        return panel.child(compact::page_bar(s, "projects-header", p, std::iter::once(title).chain(new).collect())).child(body);
    }
    let count = st.projects.len();
    let header = row()
        .key("projects-header")
        .w_full()
        .h(64.0)
        .pl(16.0)
        .pr(12.0)
        .gap(8.0)
        .center_y()
        .window_drag()
        .child(crate::view::sidebar::collapsed_slot(s))
        .child(text(t!("projects.title")).key("projects-title").role("heading").level(1).font(TITLE).color(p.text))
        .children((count > 0).then(|| text(count.to_string()).font(COUNT).color(p.muted)))
        .child(spacer())
        .children(ready.then(|| new_button(p, ControlSize::Small)));
    panel.child(header).child(el().w_full().h(0.5).fill(p.border).a11y_hidden()).child(body)
}

fn new_button(p: &Pal, size: ControlSize) -> El {
    button(t!("projects.new"), ButtonVariant::Neutral)
        .control_size(size)
        .icon(&ic::PLUS)
        .on_press(super::open_new)
        .build(&kit(p))
        .key("projects-new")
        .cursor(Cursor::Pointer)
        .no_window_drag()
}

fn list(s: &App, p: &Pal, st: &State, narrow: bool) -> El {
    let hosts = hosts(s);
    let gutter = if narrow { compact::GUTTER } else { 24.0 };
    let content = col()
        .w_full()
        .max_w(MEASURE + 2.0 * gutter)
        .px(gutter)
        .py(if narrow { 12.0 } else { 20.0 })
        .gap(12.0)
        .child(text(t!("projects.hint")).font(HINT).color(p.muted).w_full().wrap().mb(4.0))
        .children(st.projects.iter().map(|project| card(p, project, hosts, narrow)));
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    let bar = if narrow { session_view::scroller::Bar::ScrollView } else { session_view::scroller::Bar::default() };
    session_view::scroller::scroller("projects-scroll").bar(bar).build::<App>(p, viewport, col().w_full().items_center().child(content))
}

fn card(p: &Pal, project: &RegisteredProject, hosts: &[GitHostConnection], narrow: bool) -> El {
    let id = project.id.clone();
    let remove = move |s: &mut App, tx: &mut Tx| super::ask_delete(s, &id, tx);
    let key = format!("projects-delete-{}", project.id);
    let remove = if narrow {
        compact::icon_button(p, &key, &ic::OUTLINE_TRASH, t!("projects.delete"), remove).mt(-12.0).mr(-12.0)
    } else {
        IconButton::new(&ic::OUTLINE_TRASH)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(t!("projects.delete"))
            .on_press(remove)
            .build(&kit(p))
            .key(key)
            .help(t!("projects.delete"))
            .cursor(Cursor::Pointer)
    };
    let about = (!project.description.is_empty()).then(|| text(project.description.clone()).font(HINT).color(p.muted).w_full().wrap().max_lines(2));
    let words = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(text(project.name.clone()).role("heading").level(2).font(NAME).color(p.text).w_full().wrap_anywhere())
        .children(about);
    let target = project.id.clone();
    col()
        .key(format!("projects-card-{}", project.id))
        .role("button")
        .label(format!("{}: {}", t!("projects.edit"), project.name))
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(RADIUS)
        .fill(p.bg_base)
        .border(0.5, p.border)
        .focus_inset(p)
        .hover(p.layer1)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App, tx: &mut Tx| super::open_edit(s, &target, tx))
        .child(row().w_full().gap(12.0).items_start().child(words).child(remove))
        .child(el().w_full().h(0.5).fill(p.border).a11y_hidden())
        .children(project.repositories.iter().map(|repository| repository_line(p, repository, hosts, narrow)))
        .children(project.tracker.as_ref().map(|to| {
            let words = text(host_line(hosts, &to.connection_id, &to.project)).font(HINT).color(p.muted);
            let words = if narrow { words.wrap_anywhere() } else { words.truncate() };
            row()
                .key(format!("projects-tracker-{}", project.id))
                .w_full()
                .gap(10.0)
                .center_y()
                .child(icon(&ic::CHECKLIST, 16.0).color(p.icon_muted))
                .child(words.grow(1.0).shrink().min_w(0.0))
        }))
}

/// A repository in its project's card: its name and folder, then the branch its tasks start from.
fn repository_line(p: &Pal, repository: &RegisteredRepository, hosts: &[GitHostConnection], narrow: bool) -> El {
    let name = text(repository.name.clone()).font(REPOSITORY).color(p.text);
    let folder = text(repository.directory.clone()).font(MONO).color(p.faint);
    let branch = match &repository.base {
        Some(base) => row()
            .gap(4.0)
            .center_y()
            .min_w(0.0)
            .child(icon(&ic::BRANCH, 14.0).color(p.icon_muted))
            .child(text(base.clone()).font(MONO).color(p.muted).truncate().shrink().min_w(0.0)),
        None => text(t!("projects.noGit")).font(HINT).color(p.warning),
    };
    let source = repository.source.as_ref().map(|to| text(host_line(hosts, &to.connection_id, &to.project)).font(HINT).color(p.muted));
    let line = row().key(format!("projects-repository-{}", repository.directory)).w_full().gap(10.0);
    let glyph = icon(&ic::FOLDER, 16.0).color(p.icon_muted);
    if narrow {
        let words = col().grow(1.0).shrink().min_w(0.0).gap(2.0).child(name.w_full().wrap_anywhere()).child(folder.w_full().wrap_anywhere());
        return line.items_start().child(glyph).child(words.child(branch.w_full()).children(source.map(|source| source.w_full().wrap_anywhere())));
    }
    line.center_y()
        .child(glyph)
        .child(name)
        .child(folder.truncate().grow(1.0).shrink().min_w(0.0))
        .children(source.map(|source| source.truncate().max_w(260.0)))
        .child(branch.max_w(220.0))
}

/// Where issues are kept, by its provider, such as `Jira · ABC`.
pub(in crate::surfaces) fn tracker_line(s: &App, to: &ProjectRepository) -> String {
    let account = hosts(s).iter().find(|host| host.id == to.connection_id);
    account.map_or_else(|| to.project.clone(), |account| format!("{} · {}", account.provider.label(), to.project))
}

/// A repository on its host, such as `GitHub · acme/app`.
pub(super) fn host_line(hosts: &[GitHostConnection], connection: &str, project: &str) -> String {
    let host = hosts.iter().find(|host| host.id == connection);
    host.map_or_else(|| project.to_owned(), |host| format!("{} · {project}", host.name))
}

fn notice(p: &Pal, heading: &str, description: Option<&str>, narrow: bool, first: bool) -> El {
    let glyph = match (description, first) {
        (None, false) if heading == t!("projects.loading") => Loader::new().size(16.0).build(&kit(p)),
        _ => icon(&super::PROJECTS, 16.0).color(p.icon_muted),
    };
    let action = first.then(|| {
        let size = if narrow { ControlSize::Regular } else { ControlSize::Small };
        let new = new_button(p, size).mt(8.0);
        if narrow { new.h(compact::TOUCH) } else { new }
    });
    let copy = col()
        .w_full()
        .gap(4.0)
        .items_center()
        .child(text(heading.to_owned()).role("heading").level(2).font(TITLE).color(p.text).align(Align::Center).wrap())
        .children(description.map(|words| text(words.to_owned()).font(HINT).color(p.muted).align(Align::Center).wrap()));
    col()
        .key("projects-empty")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .center()
        .child(col().w_full().max_w(440.0).px(24.0).gap(8.0).items_center().child(glyph).child(copy).children(action))
}
