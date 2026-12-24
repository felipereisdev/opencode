//! The project form's dialog: the name, what the project is, its repositories, and
//! the Jira project its issues are in. Choosing a folder reads its branches, one of which becomes the base, and finds its GitHub or GitLab
//! repository from `origin`.

use opencode_i18n::t;
use opencode_kit::model::{GitHostConnection, RepositoryInspection};
use opencode_ui::dialog::TITLE;
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::{DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal};
use rune::{Align, Color, Cursor, Cx, El, TextStyle, Tx, col, icon, row, spacer, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Loader, TextArea, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::form::{Entry, Event, Form, Phase, Read, Source, Tracker};
use super::{PROJECTS_STATE, add_repository, dispatch, state};

const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const HINT: TextStyle = TextStyle::new(12.0, 440.0).lh(18.0);
const NAME: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);
const MONO: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).mono();
/// The room a repository's row labels take beside their controls.
const LABEL_W: f32 = 96.0;
/// More branches than this get a search field over them.
const FEW: usize = 8;

/// The dialog's form, or a field for the frame it closes on.
fn form(s: &mut App) -> &mut Form {
    state(s).form.get_or_insert_with(|| Box::new(Form::new()))
}

pub fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let Some(open) = s.kernel.slots.get(&PROJECTS_STATE).form.as_deref() else { return Vec::new() };
    let narrow = compact::on(s);
    let win = dialog_window(cx, s.effective_zoom());
    let heading = if open.id.is_some() { t!("projects.form.editTitle") } else { t!("projects.form.newTitle") };
    let fields = fields(s, p, open, narrow);
    let (cancel, save) = actions(p, open);
    let close = |s: &mut App, tx: &mut Tx| dispatch(s, Event::Close, tx);
    let card = |kind| dialog_card(p, kind).key("projects-form-card").role("dialog").label_static(heading).clip_soft(0.0);
    if !narrow {
        let viewport = col().w_full().shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
        let scroll = session_view::scroller::scroller("projects-form-scroll").build::<App>(p, viewport, fields);
        let footer = row().key("projects-form-footer").w_full().padding(16.0).gap(8.0).center_y().child(refusal(p, open)).child(cancel).child(save);
        let card = card(DialogKind::Form)
            // A stray click beside the dialog must not throw the form away; Cancel and Escape close it.
            .modal_tx(false, close)
            .child(row().w_full().padding(16.0).child(text(heading).font(TITLE).color(p.text)))
            .child(rune::hairline(p.border).w_full())
            .child(scroll)
            .child(rune::hairline(p.border).w_full())
            .child(footer);
        return sized_modal("projects-form-dialog", p, DialogSize::Large, Fit::Content, win, card);
    }
    let shape = compact::shape(s);
    let size = if shape == compact::Shape::Open { DialogSize::Large } else { DialogSize::Fullscreen };
    let (cancel, save) = (cancel.h(compact::TOUCH), save.h(compact::TOUCH));
    let mut bar = vec![compact::title(p, "projects-form-heading", heading, true)];
    let foot = if shape == compact::Shape::Flat {
        bar.push(row().pr(8.0).gap(8.0).center_y().child(cancel).child(save));
        None
    } else {
        Some(compact::foot("projects-form-footer", p, vec![cancel, save.grow(1.0)]).corners([0.0, 0.0, 12.0, 12.0]))
    };
    let fields = if matches!(open.phase, Phase::Refused(_)) { fields.child(refusal(p, open).w_full()) } else { fields };
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    let card = card(DialogKind::List)
        .modal_tx(false, close)
        .child(compact::bar("projects-form-header", p, bar))
        .child(session_view::scroller::scroller("projects-form-scroll").bar(session_view::scroller::Bar::ScrollView).build::<App>(p, viewport, fields))
        .children(foot);
    sized_modal("projects-form-dialog", p, size, Fit::Fixed, win, card)
}

/// Why the server refused the form, taking the footer's spare room.
fn refusal(p: &Pal, open: &Form) -> El {
    let Phase::Refused(message) = &open.phase else { return spacer() };
    text(message.clone()).key("projects-form-refused").font(HINT).color(p.danger).grow(1.0).shrink().min_w(0.0).wrap_anywhere()
}

fn actions(p: &Pal, open: &Form) -> (El, El) {
    let k = &kit(p);
    let cancel = button(t!("projects.form.cancel"), ButtonVariant::Ghost)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Close, tx))
        .build(k)
        .key("projects-form-cancel")
        .cursor(Cursor::Pointer);
    let can_save = open.can_save();
    let words = if open.id.is_some() { t!("projects.form.save") } else { t!("projects.form.create") };
    let save = button(words, if open.saving() { ButtonVariant::Loading } else { ButtonVariant::Contrast })
        .disabled(!can_save)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Submit, tx))
        .build(k)
        .key("projects-form-save")
        .cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed });
    (cancel, save)
}

fn fields(s: &App, p: &Pal, open: &Form, narrow: bool) -> El {
    let k = &kit(p);
    let name = TextInput::new(&open.name)
        .large()
        .width(None)
        .disabled(open.saving())
        .placeholder(open.suggested_name().unwrap_or_else(|| t!("projects.form.namePlaceholder")).to_owned())
        .label(t!("projects.form.name"))
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| &mut form(s).name)
        .build(k)
        .key("projects-form-name");
    let name = if narrow { name.h(compact::TOUCH) } else { name };
    let about = TextArea::new(&open.description)
        .width(None)
        .auto_grow(2, 6)
        .placeholder(t!("projects.form.descriptionPlaceholder"))
        .label(t!("projects.form.description"))
        .on_edit(|s: &mut App| &mut form(s).description)
        .build(k)
        .key("projects-form-description");
    let add = button(t!("projects.form.addRepository"), ButtonVariant::Neutral)
        .control_size(if narrow { ControlSize::Regular } else { ControlSize::Small })
        .icon(&ic::FOLDER_ADD_LEFT)
        .disabled(open.saving())
        .on_press(add_repository)
        .build(k)
        .key("projects-form-add")
        .cursor(if open.saving() { Cursor::NotAllowed } else { Cursor::Pointer });
    // A repository is never on Jira, and only Jira is a project's tracker.
    let (jiras, hosts): (Vec<_>, Vec<_>) = super::view::hosts(s).iter().cloned().partition(|host| host.provider.is_jira());
    let tracker = (crate::surfaces::board::import::enabled(s) || matches!(open.tracker, Tracker::Linked { .. })).then(|| tracker(s, p, open, &jiras, narrow));
    let repositories = col()
        .w_full()
        .min_w(0.0)
        .gap(8.0)
        .child(text(t!("projects.form.repositories")).font(LABEL).color(p.text))
        .child(text(t!("projects.form.repositoriesHint")).font(HINT).color(p.muted).w_full().wrap())
        .children(open.repositories.iter().map(|entry| repository(s, p, entry, &hosts, open.saving(), narrow)))
        .child(if narrow { add.h(compact::TOUCH).w_full() } else { row().child(add) });
    col()
        .key("projects-form-fields")
        .w_full()
        .min_w(0.0)
        .padding(16.0)
        .gap(18.0)
        .child(group(p, t!("projects.form.name"), name))
        .child(group(p, t!("projects.form.description"), about))
        .child(repositories)
        .children(tracker)
}

/// The Jira project linked to this one, or the way to link it.
fn tracker(s: &App, p: &Pal, open: &Form, jiras: &[GitHostConnection], narrow: bool) -> El {
    let hint = if jiras.is_empty() && matches!(open.tracker, Tracker::None) { t!("projects.form.noJira") } else { t!("projects.form.jiraHint") };
    let section = col()
        .key("projects-form-tracker")
        .w_full()
        .min_w(0.0)
        .gap(8.0)
        .child(text(t!("projects.form.jira")).font(LABEL).color(p.text))
        .child(text(hint).font(HINT).color(p.muted).w_full().wrap());
    let Tracker::Linked { connection, project } = &open.tracker else {
        let Some(first) = jiras.first().map(|host| host.id.clone()) else { return section };
        let link = button(t!("projects.form.linkJira"), ButtonVariant::Neutral)
            .control_size(if narrow { ControlSize::Regular } else { ControlSize::Small })
            .icon(&ic::LINK)
            .disabled(open.saving())
            .on_press(move |s: &mut App, tx: &mut Tx| {
                dispatch(s, Event::LinkTracker(first.clone()), tx);
                tx.focus("projects-form-tracker-project", false);
            })
            .build(&kit(p))
            .key("projects-form-tracker-link")
            .cursor(if open.saving() { Cursor::NotAllowed } else { Cursor::Pointer });
        return section.child(if narrow { link.h(compact::TOUCH).w_full() } else { row().child(link) });
    };
    let host = host_menu(s, p, "projects-form-tracker-host".to_owned(), jiras, connection, narrow, |s, id, tx| dispatch(s, Event::LinkTracker(id), tx));
    let key = TextInput::new(project)
        .width(None)
        .spellcheck(false)
        .disabled(open.saving())
        .placeholder(t!("projects.form.jiraPlaceholder"))
        .label(t!("projects.form.jiraProject"))
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| form(s).tracker_mut())
        .build(&kit(p))
        .key("projects-form-tracker-project")
        .h(if narrow { compact::TOUCH } else { 28.0 });
    let unlink = small(p, narrow, t!("projects.form.unlinkJira"), "projects-form-tracker-unlink".to_owned(), |s, tx| dispatch(s, Event::UnlinkTracker, tx));
    section.child(beside(host, key, unlink, narrow))
}

/// A host's menu, what is written on it and the way back: in a row, or the field under them on a phone.
fn beside(host: El, field: El, back: El, narrow: bool) -> El {
    if narrow {
        return col().w_full().min_w(0.0).gap(8.0).child(row().w_full().gap(8.0).center_y().child(host).child(spacer()).child(back)).child(field);
    }
    row().w_full().min_w(0.0).gap(8.0).center_y().child(host).child(field.grow(1.0).shrink().min_w(0.0)).child(back)
}

/// The menu of the saved connections, showing the one whose ID is `current`.
fn host_menu(
    s: &App,
    p: &Pal,
    anchor: String,
    hosts: &[GitHostConnection],
    current: &str,
    narrow: bool,
    pick: impl Fn(&mut App, String, &mut Tx) + Clone + 'static,
) -> El {
    let name = hosts.iter().find(|host| host.id == current).map_or_else(|| t!("projects.form.hostRemoved").to_owned(), |host| host.name.clone());
    let (rows, picked, at) = (hosts.to_vec(), current.to_owned(), anchor.clone());
    menu_box(s, p, &anchor, t!("projects.form.host"), name, narrow).max_w(180.0).menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
        let menu = rows.iter().fold(Menu::new(t!("projects.form.host")).align(Align::Start).gap(4.0), |menu, host| {
            menu.item(Item::new(host.id.clone(), host.name.clone()).checked(host.id == picked))
        });
        let pick = pick.clone();
        popup::open(s, menu, at.clone(), tx, move |s: &mut App, picked, tx| {
            if let Some(id) = picked {
                pick(s, id.to_owned(), tx);
            }
        });
    })
}

fn group(p: &Pal, words: &str, control: El) -> El {
    col().w_full().min_w(0.0).gap(8.0).child(text(words.to_owned()).font(LABEL).color(p.text)).child(control)
}

/// One repository: its folder, the branch tasks start from, and the repository behind it.
fn repository(s: &App, p: &Pal, entry: &Entry, hosts: &[GitHostConnection], saving: bool, narrow: bool) -> El {
    let key = entry.key;
    let remove = move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Remove(key), tx);
    let remove_key = format!("projects-form-remove-{key}");
    let remove = if narrow {
        compact::icon_button(p, &remove_key, &ic::XMARK_SMALL, t!("projects.form.remove"), remove).mt(-10.0).mr(-10.0)
    } else {
        IconButton::new(&ic::XMARK_SMALL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(t!("projects.form.remove"))
            .disabled(saving)
            .on_press(remove)
            .build(&kit(p))
            .key(remove_key)
            .help(t!("projects.form.remove"))
            .cursor(if saving { Cursor::NotAllowed } else { Cursor::Pointer })
    };
    let words = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(text(entry.name.clone()).font(NAME).color(p.text).w_full().wrap_anywhere())
        .child(text(entry.directory.clone()).font(MONO).color(p.faint).w_full().wrap_anywhere());
    let head = row().w_full().gap(10.0).items_start().child(icon(&ic::FOLDER, 16.0).color(p.icon_muted).mt(1.0)).child(words).child(remove);
    let body = match &entry.read {
        Read::Loading => vec![row()
            .gap(8.0)
            .center_y()
            .child(Loader::new().size(14.0).build(&kit(p)))
            .child(text(t!("projects.form.reading")).font(HINT).color(p.muted))],
        Read::Failed(message) => vec![failed(p, key, message, narrow)],
        Read::Ready(found) if !found.git => vec![text(t!("projects.form.noGit")).font(HINT).color(p.warning).w_full().wrap()],
        Read::Ready(found) => vec![
            line(p, narrow, t!("projects.form.base"), branch_menu(s, p, entry, found, narrow)),
            line(p, narrow, t!("projects.form.source"), source(s, p, entry, found, hosts, saving, narrow)),
        ],
    };
    col()
        .key(format!("projects-form-repository-{key}"))
        .w_full()
        .min_w(0.0)
        .padding(12.0)
        .gap(12.0)
        .radius(8.0)
        .border(0.5, p.border)
        .child(head)
        .children(body)
}

/// A labelled control of a repository: beside its label, or under it on a phone.
fn line(p: &Pal, narrow: bool, words: &str, control: El) -> El {
    let label = text(words.to_owned()).font(HINT).color(p.muted);
    if narrow {
        return col().w_full().min_w(0.0).gap(4.0).child(label).child(control);
    }
    let control = row().grow(1.0).shrink().min_w(0.0).child(control);
    row().w_full().gap(12.0).items_start().child(label.w(LABEL_W).mt(5.0)).child(control)
}

fn failed(p: &Pal, key: u64, message: &str, narrow: bool) -> El {
    let retry = small(p, narrow, t!("projects.form.retry"), format!("projects-form-retry-{key}"), move |s, tx| dispatch(s, Event::Retry(key), tx));
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text(message.to_owned()).font(HINT).color(p.danger).grow(1.0).shrink().min_w(0.0).wrap_anywhere())
        .child(retry)
}

fn small(p: &Pal, narrow: bool, words: &str, key: String, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let control = button(words, ButtonVariant::GhostMuted)
        .control_size(if narrow { ControlSize::Regular } else { ControlSize::Small })
        .on_press(press)
        .build(&kit(p))
        .key(key)
        .cursor(Cursor::Pointer);
    if narrow { control.h(compact::TOUCH) } else { control }
}

/// A control that opens a menu, showing what is picked.
fn menu_box(s: &App, p: &Pal, anchor: &str, label: &str, words: String, narrow: bool) -> El {
    let open = s.popup().open_at(anchor);
    row()
        .key(anchor.to_owned())
        .role("button")
        .label(format!("{label}: {words}"))
        .expanded(open)
        .h(if narrow { compact::TOUCH } else { 28.0 })
        .px(10.0)
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .radius(6.0)
        .border(0.5, p.border)
        .focus_default(p)
        .fill(if open { p.pressed } else { Color::TRANSPARENT })
        .hover(if open { p.pressed } else { p.layer2 })
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .child(text(words).font(CTRL).color(p.text).truncate().shrink().min_w(0.0))
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}

/// The base branch, picked from the repository's.
fn branch_menu(s: &App, p: &Pal, entry: &Entry, found: &RepositoryInspection, narrow: bool) -> El {
    let key = entry.key;
    let anchor = format!("projects-form-base-{key}");
    let current = entry.base.clone().unwrap_or_default();
    // A saved base whose branch is gone is still what tasks would start from.
    let branches: Vec<String> = (!current.is_empty() && !found.branches.contains(&current)).then(|| current.clone()).into_iter().chain(found.branches.iter().cloned()).collect();
    let words = if current.is_empty() { t!("projects.form.pickBase").to_owned() } else { current.clone() };
    let control = menu_box(s, p, &anchor, t!("projects.form.base"), words, narrow);
    let control = if narrow { control.w_full().justify_between() } else { control };
    let at = anchor.clone();
    control.menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
        let pick = move |s: &mut App, picked: Option<&str>, tx: &mut Tx| {
            if let Some(branch) = picked {
                dispatch(s, Event::PickBase { key, branch: branch.to_owned() }, tx);
            }
        };
        if branches.len() <= FEW {
            return popup::open(s, branch_rows(&branches, &current, ""), at.clone(), tx, pick);
        }
        let (all, current) = (branches.clone(), current.clone());
        popup::open_searchable(s, t!("projects.form.searchBase"), move |_: &App, query| branch_rows(&all, &current, query), at.clone(), tx, pick);
    })
}

/// The branches whose names hold `query`, ignoring case.
fn branch_rows(branches: &[String], current: &str, query: &str) -> Menu {
    let query = query.trim().to_lowercase();
    let menu = Menu::new(t!("projects.form.base")).align(Align::Start).gap(4.0).rows_before_scroll(9.5);
    let shown: Vec<&String> = branches.iter().filter(|branch| query.is_empty() || branch.to_lowercase().contains(&query)).collect();
    if shown.is_empty() {
        return menu.item(Item::new("", t!("projects.form.noBranch")).enabled(false));
    }
    shown.into_iter().fold(menu, |menu, branch| menu.item(Item::new(branch.clone(), branch.clone()).checked(branch == current)))
}

/// The GitHub or GitLab repository behind the folder: the one `origin` points at, or another.
fn source(s: &App, p: &Pal, entry: &Entry, found: &RepositoryInspection, hosts: &[GitHostConnection], saving: bool, narrow: bool) -> El {
    let key = entry.key;
    let Source::Chosen { connection, project } = &entry.source else {
        let words = found.detected.as_ref().map_or_else(
            || if hosts.is_empty() { t!("projects.form.noHosts") } else { t!("projects.form.noSource") }.to_owned(),
            |to| format!("{} · {}", super::view::host_line(hosts, &to.connection_id, &to.project), t!("projects.form.fromOrigin")),
        );
        let ink = if found.detected.is_some() { p.text } else { p.muted };
        let line = row().w_full().gap(8.0).center_y().child(text(words).font(CTRL).color(ink).wrap_anywhere().shrink().min_w(0.0).my(6.0));
        let first = hosts.first().map(|host| host.id.clone());
        return line.children(first.map(|first| {
            let change = move |s: &mut App, tx: &mut Tx| dispatch(s, Event::ChooseSource { key, connection: first.clone() }, tx);
            small(p, narrow, t!("projects.form.otherSource"), format!("projects-form-source-{key}"), change)
        }));
    };
    let pick = move |s: &mut App, connection: String, tx: &mut Tx| dispatch(s, Event::ChooseSource { key, connection }, tx);
    let host = host_menu(s, p, format!("projects-form-host-{key}"), hosts, connection, narrow, pick);
    let path = TextInput::new(project)
        .width(None)
        .spellcheck(false)
        .disabled(saving)
        .placeholder(t!("projects.form.sourcePlaceholder"))
        .label(t!("projects.form.source"))
        .selection_style(p.field_selection)
        .on_edit(move |s: &mut App| form(s).source_mut(key))
        .build(&kit(p))
        .key(format!("projects-form-path-{key}"))
        .h(if narrow { compact::TOUCH } else { 28.0 });
    let origin = small(p, narrow, t!("projects.form.useOrigin"), format!("projects-form-origin-{key}"), move |s, tx| dispatch(s, Event::UseOrigin(key), tx));
    beside(host, path, origin, narrow)
}
