//! The import dialog: the project, where its issues come from, the filters, and the open issues to pick; then
//! the import's progress and whatever could not be imported.

use opencode_i18n::t;
use opencode_kit::model::{TaskHost, TaskInfo, TaskIssue};
use opencode_ui::dialog::TITLE;
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::{DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal};
use rune::{Align, Color, Cursor, Cx, El, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, Checkbox, CheckboxColors, Kit, Loader, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::board::BOARD_STATE;
use crate::surfaces::compact;
use crate::surfaces::projects::choices;

use super::{Event, Failure, Import, Listed, More, Origin, Phase, Run, dispatch};

const NAME: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const HINT: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);
const MONO: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).mono();

pub fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let Some(import) = s.kernel.slots.get(&BOARD_STATE).import.as_deref() else { return Vec::new() };
    let win = dialog_window(cx, s.effective_zoom());
    let narrow = compact::on(s);
    let heading = t!("board.import.title");
    let gutter = 16.0;
    let mut content = col().w_full().min_w(0.0).padding(gutter).gap(12.0);
    if import.browsing() {
        content = content.child(filters(s, p, import, narrow));
    }
    content = content.child(body(p, import, narrow));
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).scroll_fade(rune::ScrollFade::strength(16.0));
    let bar = if narrow { session_view::scroller::Bar::ScrollView } else { session_view::scroller::Bar::default() };
    let scroll = session_view::scroller::scroller("board-import-scroll").bar(bar).build::<App>(p, viewport, content);
    let (cancel, submit) = actions(p, import);
    let card = |kind| {
        dialog_card(p, kind).key("board-import-card").role("dialog").label_static(heading).clip_soft(0.0)
    };
    let close = |s: &mut App, tx: &mut Tx| dispatch(s, Event::Close, tx);
    if !narrow {
        let footer = row().key("board-import-footer").w_full().padding(16.0).gap(8.0).center_y().children(source_line(p, import)).child(spacer()).child(cancel).children(submit);
        let card = card(DialogKind::Form)
            .modal_tx(true, close)
            .child(row().w_full().padding(16.0).child(text(heading).font(TITLE).color(p.text)))
            .child(rune::hairline(p.border).w_full())
            .child(scroll)
            .child(rune::hairline(p.border).w_full())
            .child(footer);
        return sized_modal("board-import-dialog", p, DialogSize::Large, Fit::Fixed, win, card);
    }
    let shape = compact::shape(s);
    let size = if shape == compact::Shape::Open { DialogSize::Large } else { DialogSize::Fullscreen };
    let cancel = cancel.h(compact::TOUCH);
    let submit = submit.map(|submit| submit.h(compact::TOUCH));
    let mut head = vec![compact::title(p, "board-import-heading", heading, true)];
    let foot = if shape == compact::Shape::Flat {
        head.push(row().pr(8.0).gap(8.0).center_y().child(cancel).children(submit));
        None
    } else {
        let buttons = std::iter::once(cancel).chain(submit.map(|submit| submit.grow(1.0))).collect();
        Some(compact::foot("board-import-footer", p, buttons).corners([0.0, 0.0, 12.0, 12.0]))
    };
    let card = card(DialogKind::List)
        // A stray tap beside the dialog must not stop an import; Cancel closes it.
        .modal_tx(false, close)
        .child(compact::bar("board-import-header", p, head))
        .child(scroll)
        .children(foot);
    sized_modal("board-import-dialog", p, size, Fit::Fixed, win, card)
}

/// The kit with check boxes that read on a dialog's raised surface, checked or not.
fn check_kit(p: &Pal) -> Kit {
    let mut k = Kit::clone(&kit(p));
    let base = CheckboxColors::kit(&k);
    k.metrics.checkbox = Some(CheckboxColors { fill: p.text, border: p.text, mark: p.bg_base, unchecked_border: Some(p.icon_muted), ..base });
    k
}

/// The buttons that end the dialog: the way out, and what goes on.
fn actions(p: &Pal, import: &Import) -> (El, Option<El>) {
    let k = &kit(p);
    let leave = match &import.phase {
        Phase::Importing(_) => t!("board.import.stop"),
        Phase::Finished { .. } => t!("board.import.close"),
        _ => t!("board.form.cancel"),
    };
    let cancel = button(leave, ButtonVariant::Ghost)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Close, tx))
        .build(k)
        .key("board-import-cancel")
        .cursor(Cursor::Pointer);
    let picked = import.picked();
    let words = match (&import.phase, picked) {
        (Phase::Importing(run), _) => t!("board.import.progress", done = run.done() + 1, total = run.total()).to_owned(),
        (_, 0) => t!("board.import.submit").to_owned(),
        (_, 1) => t!("board.import.submitOne").to_owned(),
        (_, n) => t!("board.import.submitMany", count = n).to_owned(),
    };
    let importing = matches!(import.phase, Phase::Importing(_));
    let enabled = picked > 0;
    let submit = (!matches!(import.phase, Phase::Finished { .. })).then(|| {
        button(words, if importing { ButtonVariant::Loading } else { ButtonVariant::Contrast })
            .disabled(!enabled)
            .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Submit, tx))
            .build(k)
            .key("board-import-submit")
            .cursor(if enabled { Cursor::Pointer } else { Cursor::NotAllowed })
    });
    (cancel, submit)
}

/// Where the issues come from, such as `GitHub · acme/app`.
fn source_line(p: &Pal, import: &Import) -> Option<El> {
    let (host, project) = import.repository.as_ref()?;
    Some(text(format!("{} · {project}", host.label())).key("board-import-repository").font(META).color(p.muted).truncate().shrink().min_w(0.0))
}

fn filters(s: &App, p: &Pal, import: &Import, narrow: bool) -> El {
    let k = &kit(p);
    let height = if narrow { compact::TOUCH } else { 32.0 };
    let search = TextInput::new(&import.search)
        .width(None)
        .spellcheck(false)
        .placeholder(t!("board.import.search"))
        .label(t!("board.import.search"))
        .selection_style(p.field_selection)
        .on_edit(|s: &mut App| {
            let st = s.kernel.slots.get_mut(&BOARD_STATE);
            // The field only shows while the dialog is open.
            st.import.as_deref_mut().map_or(&mut st.title, |import| &mut import.search)
        })
        .build(k)
        .key("board-import-search")
        .h(height);
    let assigned = Checkbox::new(import.assigned)
        .label(t!("board.import.assigned"))
        .on_toggle_tx(|s: &mut App, tx: &mut Tx| dispatch(s, Event::ToggleAssigned, tx))
        .build(&check_kit(p))
        .key("board-import-assigned")
        .cursor(Cursor::Pointer);
    let assigned = if narrow { assigned.min_h(compact::TOUCH) } else { assigned };
    let project = project_menu(s, p, import).h(height);
    let origin = origin_menu(s, p, import).map(|menu| menu.h(height));
    let labels = (!import.labels.is_empty()).then(|| label_menu(s, p, import).h(height));
    let choices = row().w_full().gap(8.0).center_y().flex_wrap().child(project).children(origin).children(labels).child(assigned);
    let choices = if narrow { choices.children(source_line(p, import).map(|line| line.w_full())) } else { choices };
    col().key("board-import-filters").w_full().gap(8.0).child(choices).child(search)
}

fn menu_box(s: &App, p: &Pal, anchor: &'static str, label: &str, words: String) -> El {
    let open = s.popup().open_at(anchor);
    row()
        .key(anchor)
        .role("button")
        .label(format!("{label}: {words}"))
        .expanded(open)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .max_w(260.0)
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

fn project_menu(s: &App, p: &Pal, import: &Import) -> El {
    let anchor = "board-import-project";
    let current = import.project.key().to_owned();
    menu_box(s, p, anchor, t!("board.form.project"), import.project.name.clone()).menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
        let menu = choices(s).into_iter().fold(Menu::new(t!("board.form.project")).align(Align::Start).gap(4.0), |menu, project| {
            menu.item(Item::new(project.key().to_owned(), project.name.clone()).checked(project.key() == current))
        });
        popup::open(s, menu, anchor, tx, |s: &mut App, picked, tx| {
            let project = picked.and_then(|key| choices(s).into_iter().find(|project| project.key() == key));
            if let Some(project) = project {
                dispatch(s, Event::PickProject(project), tx);
            }
        });
    })
}

/// Where the issues come from, when the project has several repositories or a Jira project too.
fn origin_menu(s: &App, p: &Pal, import: &Import) -> Option<El> {
    let project = &import.project;
    let tracker = project.tracker.as_ref().map(|to| (Origin::Tracker, format!("{} · {}", TaskHost::Jira.label(), to.project)));
    let origins: Vec<(Origin, String)> =
        tracker.into_iter().chain(project.repositories.iter().map(|repository| (Origin::Repository(repository.directory.clone()), repository.name.clone()))).collect();
    if origins.len() < 2 {
        return None;
    }
    let anchor = "board-import-from";
    let current = import.origin.clone();
    let name = origins.iter().find(|(origin, _)| *origin == current).map_or_else(String::new, |(_, name)| name.clone());
    Some(menu_box(s, p, anchor, t!("board.import.from"), name).menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
        let menu = origins.iter().enumerate().fold(Menu::new(t!("board.import.from")).align(Align::Start).gap(4.0), |menu, (at, (origin, name))| {
            menu.item(Item::new(at.to_string(), name.clone()).checked(*origin == current))
        });
        let origins = origins.clone();
        popup::open(s, menu, anchor, tx, move |s: &mut App, picked, tx| {
            if let Some((origin, _)) = picked.and_then(|at| at.parse::<usize>().ok()).and_then(|at| origins.get(at)) {
                dispatch(s, Event::PickOrigin(origin.clone()), tx);
            }
        });
    }))
}

fn label_menu(s: &App, p: &Pal, import: &Import) -> El {
    let anchor = "board-import-label";
    let (labels, current) = (import.labels.clone(), import.label.clone());
    let words = current.clone().unwrap_or_else(|| t!("board.import.anyLabel").to_owned());
    menu_box(s, p, anchor, t!("board.import.label"), words).menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
        let any = Menu::new(t!("board.import.label")).align(Align::Start).gap(4.0).item(Item::new("", t!("board.import.anyLabel")).checked(current.is_none()));
        let menu = labels.iter().fold(any, |menu, label| menu.item(Item::new(label.clone(), label.clone()).checked(current.as_ref() == Some(label))));
        popup::open(s, menu, anchor, tx, |s: &mut App, picked, tx| {
            if let Some(label) = picked {
                dispatch(s, Event::PickLabel((!label.is_empty()).then(|| label.to_owned())), tx);
            }
        });
    })
}

fn body(p: &Pal, import: &Import, narrow: bool) -> El {
    match &import.phase {
        Phase::Loading => notice(p, t!("board.import.loading"), None).child(Loader::new().build(&kit(p))),
        Phase::Listed(list) if list.issues.is_empty() => {
            let filtered = import.label.is_some() || import.assigned || !import.search.text.trim().is_empty();
            let (title, hint) = if filtered {
                (t!("board.import.noMatch"), t!("board.import.noMatchHint"))
            } else {
                (t!("board.import.empty"), t!("board.import.emptyHint"))
            };
            notice(p, title, Some(hint))
        }
        Phase::Listed(list) => issues(p, import, list, narrow),
        Phase::NoRepository(message) => notice(p, t!("board.import.noOrigin"), Some(message)).child(
            button(t!("board.import.chooseOrigin"), ButtonVariant::Neutral)
                .on_press(super::choose_origin)
                .build(&kit(p))
                .key("board-import-choose-origin")
                .cursor(Cursor::Pointer),
        ),
        Phase::Failed(message) => notice(p, t!("board.import.failed"), Some(message)).child(retry(p, t!("board.import.retry"))),
        Phase::Importing(run) => importing(p, import, run),
        Phase::Finished { imported, failed } => finished(p, import, *imported, failed),
    }
}

fn retry(p: &Pal, words: &str) -> El {
    button(words, ButtonVariant::Neutral)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Retry, tx))
        .build(&kit(p))
        .key("board-import-retry")
        .cursor(Cursor::Pointer)
}

fn notice(p: &Pal, title: &str, hint: Option<&str>) -> El {
    col()
        .key("board-import-notice")
        .role("status")
        .w_full()
        .px(16.0)
        .py(40.0)
        .gap(12.0)
        .items_center()
        .child(text(title.to_owned()).font(NAME).color(p.text).align(Align::Center).wrap())
        .children(hint.map(|hint| text(hint.to_owned()).font(HINT).color(p.muted).align(Align::Center).wrap_anywhere()))
}

fn issues(p: &Pal, import: &Import, list: &Listed, narrow: bool) -> El {
    let k = &kit(p);
    let checks = &check_kit(p);
    let all = Checkbox::new(list.all_picked())
        .indeterminate(!list.picked.is_empty() && !list.all_picked())
        .label(t!("board.import.selectAll"))
        .on_toggle_tx(|s: &mut App, tx: &mut Tx| dispatch(s, Event::ToggleAll, tx))
        .build(checks)
        .key("board-import-all")
        .cursor(Cursor::Pointer);
    let all = if narrow { all.min_h(compact::TOUCH) } else { all.min_h(28.0) };
    let mut rows = col().key("board-import-issues").role("list").label(t!("board.import.title")).w_full().radius(8.0).border(0.5, p.border).clip_soft(0.0);
    for (i, issue) in list.issues.iter().enumerate() {
        if i > 0 {
            rows = rows.child(el().w_full().h(0.5).fill(p.border).a11y_hidden());
        }
        rows = rows.child(issue_row(p, checks, import, issue, list.picked.contains(&issue.number), narrow));
    }
    let more = (list.more != More::None).then(|| {
        let loading = matches!(list.more, More::Loading(_));
        let more = button(t!("board.import.more"), if loading { ButtonVariant::Loading } else { ButtonVariant::Neutral })
            .disabled(loading)
            .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::LoadMore, tx))
            .build(k)
            .key("board-import-more")
            .cursor(if loading { Cursor::NotAllowed } else { Cursor::Pointer });
        if narrow { more.w_full().h(compact::TOUCH) } else { row().w_full().center().child(more) }
    });
    col().w_full().gap(8.0).children(list.has_importable().then_some(all)).child(rows).children(more)
}

/// An issue to pick; one that is a task already only says so.
fn issue_row(p: &Pal, checks: &Kit, import: &Import, issue: &TaskIssue, picked: bool, narrow: bool) -> El {
    let number = issue.number;
    let reference = import.reference(number);
    let taken = issue.task_id.is_some();
    let ink = if taken { p.muted } else { p.text };
    let title = row()
        .w_full()
        .gap(8.0)
        .items_start()
        .child(text(reference.clone()).font(MONO).color(p.muted).pt(1.0))
        .child(text(issue.title.clone()).font(NAME).color(ink).wrap_anywhere().max_lines(2).shrink().min_w(0.0));
    let mut facts: Vec<String> = Vec::new();
    if taken {
        facts.push(t!("board.import.imported").to_owned());
    }
    // Jira gives people's names, the others their logins.
    let named = import.repository.as_ref().is_some_and(|(host, _)| host.is_jira());
    facts.extend(issue.author.as_ref().map(|author| if named { author.clone() } else { format!("@{author}") }));
    facts.extend(issue.labels.iter().cloned());
    match issue.comments {
        0 => {}
        1 => facts.push(t!("board.import.comment").to_owned()),
        n => facts.push(t!("board.import.comments", count = n).to_owned()),
    }
    let words = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(title)
        .children((!facts.is_empty()).then(|| text(facts.join(" · ")).font(META).color(p.muted).w_full().truncate()));
    let mark = if taken {
        row().size(16.0, 16.0).center().child(icon(&ic::CHECK, 14.0).color(p.icon_muted))
    } else {
        Checkbox::new(picked).label(issue.title.clone()).hide_label().build(checks).a11y_hidden()
    };
    let line = row()
        .key(format!("board-import-issue-{number}"))
        .w_full()
        .px(12.0)
        .py(if narrow { 12.0 } else { 9.0 })
        .gap(10.0)
        .items_start()
        .child(row().h(18.0).center_y().child(mark))
        .child(words);
    if taken {
        return line.role("listitem").cursor(Cursor::Default);
    }
    line.role("checkbox")
        .checked(picked)
        .label(format!("{reference} {}", issue.title))
        .fill(if picked { p.layer2 } else { Color::TRANSPARENT })
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Toggle(number), tx))
}

fn importing(p: &Pal, import: &Import, run: &Run) -> El {
    let title = t!("board.import.importing", issue = import.reference(run.current.number)).to_owned();
    notice(p, &title, Some(&run.current.title))
        .child(Loader::new().build(&kit(p)))
        .child(text(t!("board.import.importingHint")).font(META).color(p.muted).align(Align::Center).wrap())
}

fn finished(p: &Pal, import: &Import, imported: usize, failed: &[Failure]) -> El {
    let title = t!("board.import.partial", done = imported, total = imported + failed.len()).to_owned();
    let mut out = col().key("board-import-finished").role("status").w_full().gap(12.0).child(text(title).font(NAME).color(p.text).w_full().wrap());
    for failure in failed {
        out = out.child(
            col()
                .w_full()
                .gap(2.0)
                .child(text(format!("{} {}", import.reference(failure.number), failure.title)).font(CTRL).color(p.text).w_full().wrap_anywhere())
                .child(text(failure.reason.clone()).font(META).color(p.danger).w_full().wrap_anywhere()),
        );
    }
    out.child(row().child(retry(p, t!("board.import.back"))))
}

/// The issue a task came from, as a link to it.
pub(in crate::surfaces::board) fn source_link(p: &Pal, task: &TaskInfo, touch: bool) -> Option<El> {
    let source = task.source.as_ref()?;
    let url = source.url.clone();
    let words = source.reference();
    let link = row()
        .key("board-detail-source")
        .role("link")
        .label(format!("{} {words}", t!("board.source.open", host = source.host.label())))
        .help(t!("board.source.open", host = source.host.label()))
        .gap(4.0)
        .center_y()
        .min_w(0.0)
        .shrink()
        .radius(4.0)
        .focus_default(p)
        .cursor(Cursor::Pointer)
        .on_press(move |_: &mut App, tx: &mut Tx| {
            crate::open_in::open_external(tx, &url);
        })
        .child(text(format!("{} {words}", t!("board.source.issue"))).font(MONO).color(p.accent).truncate().shrink().min_w(0.0))
        .child(icon(&ic::ARROW_UP_RIGHT, 12.0).color(p.accent));
    Some(if touch { row().w_full().h(compact::TOUCH).center_y().child(link) } else { link })
}
