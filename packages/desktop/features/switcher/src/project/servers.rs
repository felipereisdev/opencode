//! The location dialog across servers (`new-session/project/controller.ts`, `selector.tsx`,
//! `location/dialog.tsx`): once more than one server is listed, its projects are every ready
//! server's, used ones first then by recent activity, each tagged with its server unless it's the
//! app's own; a query also matches a server's name; and Add project first asks which server
//! (the Servers step). Picking another server's project moves the new session there.

use std::collections::HashMap;

use opencode_i18n::t;
use opencode_kit::model::{Project, project_git};
use opencode_kit::servers::ServerKey;
use rune::{El, Icon, TextStyle, icon, row, text};
use rune_theme_opencode::icons as ic;
use opencode_ui::palette::Pal;

use super::{ProjectSwitcherHost, RowKind, StepMode, SwitcherRow, matches_query};
use crate::folder_name;

/// How a server's row and tag mark it (`PromptServer.kind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The app's own: no tag, the monitor.
    Current,
    /// Added by address: the globe.
    Remote,
    /// A plugin's (WSL, SSH): the terminal.
    Plugin,
}

/// A project as the dialog offers it: one row, whatever number of repositories it has.
#[derive(Clone, Debug)]
pub struct Offered {
    pub id: String,
    pub name: String,
    /// Its checkouts, never empty; a session on the project starts in the first.
    pub checkouts: Vec<Project>,
}

/// A ready server, as the dialog lists it.
#[derive(Clone, Debug)]
pub struct Listed {
    pub key: ServerKey,
    pub name: String,
    /// "This computer" beside the app's own.
    pub hint: Option<String>,
    pub kind: Kind,
    pub offered: Vec<Offered>,
    /// The projects this client has not added: never listed, but a session there still names its own.
    pub others: Vec<Project>,
    /// Each drilled project's worktrees.
    pub worktrees: HashMap<String, Vec<String>>,
    pub checkout_branch: Option<(String, String)>,
}

fn projects_eq(a: &[Project], b: &[Project]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.id == y.id
                && x.name == y.name
                && x.directory == y.directory
                && x.active == y.active
                && x.icon == y.icon
        })
}

impl PartialEq for Listed {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key
            && self.name == other.name
            && self.hint == other.hint
            && self.kind == other.kind
            && self.checkout_branch == other.checkout_branch
            && self.worktrees == other.worktrees
            && self.offered.len() == other.offered.len()
            && self.offered.iter().zip(&other.offered).all(|(a, b)| a.id == b.id && a.name == b.name && projects_eq(&a.checkouts, &b.checkouts))
            && projects_eq(&self.others, &other.others)
    }
}

impl Eq for Listed {}

impl Listed {
    pub fn project(&self, id: &str) -> Option<&Project> {
        self.offered.iter().flat_map(|o| &o.checkouts).chain(&self.others).find(|p| p.id == id)
    }
}

/// The ready servers that aren't down, read through the host when more than one is listed
/// (`controller.ts:48-64`); none with one server.
pub fn read(host: &mut dyn ProjectSwitcherHost) -> Vec<Listed> {
    let drilled = match host.project_switcher().mode() {
        Some(StepMode::Worktrees { project, .. } | StepMode::Branches { project, .. }) => Some(project.clone()),
        _ => None,
    };
    host.read_listed_servers(drilled.as_deref())
}

/// Each poll while the dialog is open: what each server lists now.
pub fn poll(host: &mut dyn ProjectSwitcherHost) -> bool {
    if !host.project_switcher().is_open() {
        return false;
    }
    let next = read(host);
    if next.as_slice() == host.project_switcher().servers() {
        return false;
    }
    let Some(open) = host.project_switcher_mut().state.open_state_mut() else {
        return false;
    };
    open.servers = next;
    true
}

/// The server step's rows (`serverEntries`).
pub fn server_rows(host: &dyn ProjectSwitcherHost, q: &str) -> Vec<SwitcherRow> {
    host.project_switcher()
        .servers()
        .iter()
        .filter(|l| matches_query(q, &[&l.name]))
        .map(|l| SwitcherRow {
            key: format!("server:{}", l.key),
            title: l.name.clone(),
            subtitle: l.hint.clone().unwrap_or_default(),
            section: "Servers",
            kind: RowKind::Server { key: l.key.clone() },
        })
        .collect()
}

/// The projects step across servers, or the other projects (`projectEntries`).
pub fn project_rows(host: &dyn ProjectSwitcherHost, q: &str) -> Vec<SwitcherRow> {
    let mut all: Vec<(&Listed, &Offered)> = host.project_switcher().servers().iter().flat_map(|l| l.offered.iter().map(move |o| (l, o))).collect();
    // By recent activity (`selector.tsx:60-66`).
    all.sort_by_key(|(_, o)| std::cmp::Reverse(o.checkouts.iter().map(|p| p.active).max()));
    let mut out: Vec<SwitcherRow> = all
        .into_iter()
        .filter(|(l, o)| offered_matches(o, q) || (l.kind != Kind::Current && matches_query(q, &[&l.name])))
        .filter_map(|(l, o)| {
            let drillable = |p: &Project| {
                opencode_kit::project::with_project_scope(l.key.as_str(), || project_git(&p.id)) || l.worktrees.get(&p.id).is_some_and(|w| !w.is_empty())
            };
            offered_row(o, format!("project:{}:{}", l.key, o.id), drillable, Some(l.key.clone()))
        })
        .collect();
    push_project_footer_rows(host, &mut out, q);
    out
}

/// Whether `q` finds a project: by its name, or by a repository's name or folder.
pub(super) fn offered_matches(o: &Offered, q: &str) -> bool {
    matches_query(q, &[&o.name]) || o.checkouts.iter().any(|p| matches_query(q, &[&p.name, &p.directory]))
}

/// A project's row. One with several repositories names them in place of its folder, and has no
/// worktrees to step into: its session works in whichever of them the prompt is about.
pub(super) fn offered_row(o: &Offered, key: String, drillable: impl Fn(&Project) -> bool, server: Option<ServerKey>) -> Option<SwitcherRow> {
    let (first, others) = o.checkouts.split_first()?;
    let several = !others.is_empty();
    let subtitle = if several { o.checkouts.iter().map(|p| p.name.as_str()).collect::<Vec<_>>().join(", ") } else { first.directory.clone() };
    Some(SwitcherRow {
        key,
        title: o.name.clone(),
        subtitle,
        section: "Projects",
        kind: RowKind::Project { id: first.id.clone(), directory: first.directory.clone(), several, drillable: !several && drillable(first), server },
    })
}

/// The checkout and New worktree, then the worktrees (`dialog.tsx:156-173`).
pub(super) fn build_worktree_rows(project: &Project, dirs: impl IntoIterator<Item = String>, server: Option<ServerKey>) -> Vec<SwitcherRow> {
    let (id, root) = (&project.id, &project.directory);
    let main = SwitcherRow {
        key: format!("wt:main:{id}"),
        title: project.name.clone(),
        subtitle: root.clone(),
        section: "Worktrees",
        kind: RowKind::Worktree { project_id: id.clone(), directory: root.clone(), main: true, server: server.clone() },
    };
    let create = SwitcherRow {
        key: format!("wt:create:{id}"),
        title: t!("workspace.new").into(),
        subtitle: t!("session.new.workspace.new.tooltip").into(),
        section: "Worktrees",
        kind: RowKind::Create { project_id: id.clone(), directory: root.clone(), server: server.clone() },
    };
    let worktrees = dirs.into_iter().map(|dir| SwitcherRow {
        key: format!("wt:{dir}"),
        title: folder_name(&dir),
        subtitle: dir.clone(),
        section: "Worktrees",
        kind: RowKind::Worktree { project_id: id.clone(), directory: dir, main: false, server: server.clone() },
    });
    [main, create].into_iter().chain(worktrees).collect()
}

pub(super) fn push_project_footer_rows(host: &dyn ProjectSwitcherHost, out: &mut Vec<SwitcherRow>, q: &str) {
    let title = t!("navigation.section.noProject");
    if host.offers_scratch() && matches_query(q, &[title]) {
        out.push(SwitcherRow {
            key: "no-project".into(),
            title: title.into(),
            subtitle: String::new(),
            section: "Projects",
            kind: RowKind::NoProject,
        });
    }
    out.push(SwitcherRow {
        key: "+add".into(),
        title: t!("session.new.project.add").into(),
        subtitle: String::new(),
        section: "Actions",
        kind: RowKind::Add,
    });
}

fn find_server<'a>(host: &'a dyn ProjectSwitcherHost, server: &ServerKey) -> Option<&'a Listed> {
    host.project_switcher().servers().iter().find(|l| l.key == *server)
}

/// A drilled project's checkout, New worktree and worktrees, on its server.
pub fn worktree_rows(host: &dyn ProjectSwitcherHost, server: &ServerKey, pid: &str) -> Vec<SwitcherRow> {
    let Some(l) = find_server(host, server) else { return Vec::new() };
    let Some(project) = l.project(pid) else { return Vec::new() };
    let dirs = l.worktrees.get(&project.id).into_iter().flatten().cloned();
    build_worktree_rows(project, dirs, Some(server.clone()))
}

/// A project of `server`'s: the dialog's project for the badge and the worktree check.
pub fn project<'a>(host: &'a dyn ProjectSwitcherHost, server: &ServerKey, id: &str) -> Option<&'a Project> {
    find_server(host, server).and_then(|l| l.project(id))
}

/// `ServerTag`: a subtle badge with the server's icon and name, for any server but the app's own
/// (`dialog.tsx:540-552`, `.new-session-location-tag`).
pub fn tag(host: &dyn ProjectSwitcherHost, p: &Pal, server: &ServerKey) -> Option<El> {
    let l = find_server(host, server).filter(|l| l.kind != Kind::Current)?;
    Some(
        row()
            .key("tag")
            .h(16.0)
            .max_w(160.0)
            .px(4.0)
            .gap(3.0)
            .radius(2.0)
            .center_y()
            .fill(p.layer3)
            .child(icon(glyph(l.kind), 12.0).color(p.muted))
            .child(text(l.name.clone()).font(TextStyle::new(11.0, 530.0).lh(16.0).tracking(0.05)).color(p.muted).truncate().shrink().min_w(0.0)),
    )
}

/// `serverIcon`.
pub fn glyph(kind: Kind) -> &'static Icon {
    match kind {
        Kind::Current => &ic::MONITOR,
        Kind::Plugin => &ic::TERMINAL,
        Kind::Remote => &ic::GLOBE,
    }
}

/// The server's kind, for its row's glyph.
pub fn kind(host: &dyn ProjectSwitcherHost, server: &ServerKey) -> Kind {
    find_server(host, server).map_or(Kind::Current, |l| l.kind)
}
