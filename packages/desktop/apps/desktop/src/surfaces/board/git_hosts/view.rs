//! Draws Settings › Board › Connections; [`super`] holds its machine.

use opencode_feature_settings::list;
use opencode_i18n::t;
use opencode_kit::model::{GitHostConnection, TaskHost};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextEdit, TextStyle, Tx, col, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Loader, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::board::import;
use crate::surfaces::compact;

use super::super::{BOARD_STATE, source};
use super::{AddDraft, Editor, Event, Load, State, Submit};

const NAME: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const HINT: TextStyle = TextStyle::new(13.0, 440.0).lh(18.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const BADGE: TextStyle = TextStyle::new(11.0, 530.0).lh(16.0);
const LABEL: TextStyle = TextStyle::new(12.0, 530.0).lh(16.0);
const MONO: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).mono();
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

/// Settings › Board › Connections, under its tab.
pub fn panel(s: &App, p: &Pal) -> El {
    let k = &kit(p);
    let st = &s.kernel.slots.get(&BOARD_STATE).settings.git_hosts;
    let narrow = compact::on(s);
    let body = match &st.load {
        Load::Idle | Load::Loading => row()
            .key("board-settings-git-hosts-loading")
            .gap(8.0)
            .center_y()
            .child(Loader::new().build(k))
            .child(text(t!("board.settings.gitHostsLoading")).font(CTRL).color(p.muted)),
        Load::Failed(err) => failed_card(p, err, narrow),
        Load::Loaded(connections) => loaded_body(p, connections, st, import::enabled(s), narrow),
    };
    col()
        .key("board-settings-git-hosts")
        .w_full()
        .gap(12.0)
        .child(text(t!("board.settings.gitHostsHint")).font(HINT).color(p.muted).w_full().wrap())
        .child(body)
}

fn touch_h(el: El, narrow: bool) -> El {
    if narrow { el.h(compact::TOUCH) } else { el }
}

fn btn_size(narrow: bool) -> ControlSize {
    if narrow { ControlSize::Regular } else { ControlSize::Small }
}

fn copy_for(provider: TaskHost) -> (&'static str, &'static str, &'static str, &'static str) {
    match provider {
        TaskHost::GitHub => (
            t!("board.settings.gitHostsNamePlaceholderGithub"),
            t!("board.settings.gitHostsUrlPlaceholderGithub"),
            t!("board.settings.gitHostsTokenPlaceholderGithub"),
            t!("board.settings.gitHostsTokenHintGithub"),
        ),
        TaskHost::GitLab => (
            t!("board.settings.gitHostsNamePlaceholderGitlab"),
            t!("board.settings.gitHostsUrlPlaceholderGitlab"),
            t!("board.settings.gitHostsTokenPlaceholderGitlab"),
            t!("board.settings.gitHostsTokenHintGitlab"),
        ),
        TaskHost::Jira => (
            t!("board.settings.gitHostsNamePlaceholderJira"),
            t!("board.settings.gitHostsUrlPlaceholderJira"),
            t!("board.settings.gitHostsTokenPlaceholderJira"),
            t!("board.settings.gitHostsTokenHintJira"),
        ),
    }
}

fn card(p: &Pal, key: &'static str) -> El {
    col().key(key).w_full().padding(20.0).gap(14.0).radius(8.0).fill(p.layer1).box_shadow(Pal::ring_in(p.border_muted))
}

fn failed_card(p: &Pal, err: &str, narrow: bool) -> El {
    let retry = touch_h(
        button(t!("board.settings.gitHostsRetry"), ButtonVariant::Neutral)
            .control_size(btn_size(narrow))
            .on_press(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::LoadRequested, tx))
            .build(&kit(p))
            .key("board-git-hosts-retry")
            .cursor(Cursor::Pointer),
        narrow,
    );
    let retry_row = if narrow { retry.w_full() } else { row().child(retry) };
    card(p, "board-settings-git-hosts-failed")
        .child(text(err.to_owned()).font(HINT).color(p.danger).w_full().wrap())
        .child(retry_row)
}

fn is_http_url(raw: &str) -> bool {
    raw.trim().as_bytes().get(..7).is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"http://"))
}

fn http_warning_banner(p: &Pal, key: &'static str) -> El {
    row()
        .key(key)
        .w_full()
        .gap(8.0)
        .padding(10.0)
        .radius(6.0)
        .fill(p.layer2)
        .items_start()
        .child(row().h(META.line_height).center_y().child(icon(&ic::WARNING, 14.0).color(p.warning)))
        .child(text(t!("board.settings.gitHostsHttpWarning")).font(META).color(p.warning).w_full().wrap().shrink().min_w(0.0))
}

fn provider_badge(p: &Pal, provider: TaskHost) -> El {
    row().px(6.0).py(2.0).radius(4.0).fill(p.layer2).box_shadow(Pal::ring_in(p.border_muted)).center_y().child(text(provider.label()).font(BADGE).color(p.muted))
}

fn field_group(p: &Pal, key: &'static str, title: &str, input: El) -> El {
    col().key(key).w_full().min_w(0.0).gap(6.0).child(text(title.to_owned()).font(LABEL).color(p.text)).child(input)
}

fn loaded_body(p: &Pal, connections: &[GitHostConnection], st: &State, jira: bool, narrow: bool) -> El {
    let stacked = narrow || opencode_feature_settings::rows_wrap();
    let busy = st.is_busy();
    let mut out = col().w_full().gap(12.0);
    if connections.is_empty() && matches!(st.editor, Editor::Closed) {
        let add = add_button(p, narrow, busy, "board-git-hosts-add-empty");
        let empty = if stacked {
            card(p, "board-settings-git-hosts-empty")
                .child(text(t!("board.settings.gitHostsEmpty")).font(HINT).color(p.muted).w_full().wrap())
                .child(add.w_full())
        } else {
            row()
                .key("board-settings-git-hosts-empty")
                .w_full()
                .padding(20.0)
                .gap(16.0)
                .center_y()
                .radius(8.0)
                .fill(p.layer1)
                .box_shadow(Pal::ring_in(p.border_muted))
                .child(text(t!("board.settings.gitHostsEmpty")).font(HINT).color(p.muted).grow(1.0).shrink().min_w(0.0).wrap())
                .child(add)
        };
        return out.child(empty);
    }
    if !connections.is_empty() {
        let rows: Vec<El> = connections
            .iter()
            .map(|conn| connection_row(p, conn, &st.editor, busy, narrow, stacked))
            .collect();
        out = out.child(list(p, "board-settings-git-hosts-list", rows));
    }
    if let Editor::Adding(draft) = &st.editor {
        out = out.child(add_form(p, draft, jira, narrow));
    } else if !connections.is_empty() {
        let add = add_button(p, narrow, busy, "board-git-hosts-add");
        out = out.child(if narrow { add.w_full() } else { row().child(add) });
    }
    out
}

fn add_button(p: &Pal, narrow: bool, busy: bool, key: &'static str) -> El {
    touch_h(
        button(t!("board.settings.gitHostsAdd"), ButtonVariant::Neutral)
            .control_size(btn_size(narrow))
            .icon(&ic::PLUS)
            .disabled(busy)
            .on_press(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::OpenAdd, tx))
            .build(&kit(p))
            .key(key)
            .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }),
        narrow,
    )
}

fn connection_row(p: &Pal, conn: &GitHostConnection, editor: &Editor, busy: bool, narrow: bool, stacked: bool) -> El {
    let k = &kit(p);
    let size = btn_size(narrow);
    let removing = matches!(editor, Editor::Removing { id } if id == &conn.id);
    let editing_this = matches!(
        editor,
        Editor::Renaming { id, .. } | Editor::ReplacingToken { id, .. } if id == &conn.id
    );

    let mut heading = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(provider_badge(p, conn.provider))
        .child(text(conn.name.clone()).font(NAME).color(p.text));
    if !conn.username.is_empty() {
        // Jira gives the person's name, the others their login.
        let user = if conn.provider.is_jira() { conn.username.clone() } else { format!("@{}", conn.username) };
        heading = heading.child(text(user).font(META).color(p.muted));
    }
    let url = if stacked {
        text(conn.url.clone()).font(MONO).color(p.muted).w_full().wrap_anywhere()
    } else {
        text(conn.url.clone()).font(MONO).color(p.muted).w_full().truncate()
    };
    let info = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(heading).child(url);

    let (id_rename, cur_name) = (conn.id.clone(), conn.name.clone());
    let rename = touch_h(
        button(t!("board.settings.gitHostsRename"), ButtonVariant::GhostMuted)
            .control_size(size)
            .disabled(busy)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                source::dispatch_git_hosts(
                    s,
                    Event::OpenRename { id: id_rename.clone(), current_name: cur_name.clone() },
                    tx,
                );
            })
            .build(k)
            .key(format!("board-git-hosts-rename-{}", conn.id))
            .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }),
        narrow,
    );

    let id_token = conn.id.clone();
    let replace_token = touch_h(
        button(t!("board.settings.gitHostsReplaceToken"), ButtonVariant::GhostMuted)
            .control_size(size)
            .disabled(busy)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                source::dispatch_git_hosts(s, Event::OpenReplaceToken { id: id_token.clone() }, tx);
            })
            .build(k)
            .key(format!("board-git-hosts-token-{}", conn.id))
            .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }),
        narrow,
    );

    let id_remove = conn.id.clone();
    let remove_label = if removing { t!("board.settings.gitHostsRemoving") } else { t!("board.settings.gitHostsRemove") };
    let remove_variant = if removing { ButtonVariant::Loading } else { ButtonVariant::GhostMuted };
    let remove = touch_h(
        button(remove_label, remove_variant)
            .control_size(size)
            .disabled(busy)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                source::dispatch_git_hosts(s, Event::RequestRemove { id: id_remove.clone() }, tx);
            })
            .build(k)
            .key(format!("board-git-hosts-remove-{}", conn.id))
            .cursor(if busy { Cursor::NotAllowed } else { Cursor::Pointer }),
        narrow,
    );

    let actions = row().gap(6.0).center_y().flex_wrap().child(rename).child(replace_token).child(remove);
    let top = if stacked {
        col().w_full().gap(10.0).child(info.w_full()).children((!editing_this).then_some(actions.w_full()))
    } else {
        row().w_full().gap(16.0).center_y().child(info).children((!editing_this).then_some(actions))
    };

    let inline = match editor {
        Editor::Renaming { id, name, submit } if id == &conn.id => Some(rename_form(p, conn.provider, name, submit, narrow)),
        Editor::ReplacingToken { id, token, submit } if id == &conn.id => {
            Some(replace_token_form(p, conn.provider, &conn.url, token, submit, narrow))
        }
        _ => None,
    };

    col()
        .key(format!("board-git-hosts-row-{}", conn.id))
        .w_full()
        .py(16.0)
        .gap(12.0)
        .child(top)
        .children(inline)
}

struct InlineSpec<'a> {
    key: &'static str,
    submit: &'a Submit,
    can_save: bool,
    narrow: bool,
    on_submit: fn() -> Event,
}

fn rename_form(p: &Pal, provider: TaskHost, name: &TextEdit, submit: &Submit, narrow: bool) -> El {
    let k = &kit(p);
    let testing = matches!(submit, Submit::Testing);
    let can_save = !testing && !name.text.trim().is_empty();
    let (name_ph, _, _, _) = copy_for(provider);
    let field = touch_h(
        TextInput::new(name)
            .width(None)
            .disabled(testing)
            .placeholder(name_ph)
            .label(t!("board.settings.gitHostsName"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts.rename_mut())
            .on_submit(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SubmitRename, tx))
            .build(k)
            .key("board-git-hosts-rename-input"),
        narrow,
    );
    inline_form(
        p,
        InlineSpec { key: "board-git-hosts-rename-form", submit, can_save, narrow, on_submit: || Event::SubmitRename },
        field,
        None,
    )
}

fn replace_token_form(p: &Pal, provider: TaskHost, url: &str, token: &TextEdit, submit: &Submit, narrow: bool) -> El {
    let k = &kit(p);
    let testing = matches!(submit, Submit::Testing);
    let can_save = !testing && !token.text.trim().is_empty();
    let (_, _, token_ph, _) = copy_for(provider);
    let field = touch_h(
        TextInput::new(token)
            .secure()
            .spellcheck(false)
            .width(None)
            .disabled(testing)
            .placeholder(token_ph)
            .label(t!("board.settings.gitHostsToken"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts.replace_token_mut())
            .on_submit(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SubmitReplaceToken, tx))
            .build(k)
            .key("board-git-hosts-token-input"),
        narrow,
    );
    let warning = is_http_url(url).then(|| http_warning_banner(p, "board-git-hosts-token-http-warning"));
    inline_form(
        p,
        InlineSpec { key: "board-git-hosts-token-form", submit, can_save, narrow, on_submit: || Event::SubmitReplaceToken },
        field,
        warning,
    )
}

fn inline_form(p: &Pal, spec: InlineSpec<'_>, field: El, warning: Option<El>) -> El {
    let k = &kit(p);
    let testing = matches!(spec.submit, Submit::Testing);
    let size = btn_size(spec.narrow);
    let cancel = touch_h(
        button(t!("board.settings.gitHostsCancel"), ButtonVariant::Ghost)
            .control_size(size)
            .disabled(testing)
            .on_press(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::Cancel, tx))
            .build(k)
            .key("board-git-hosts-inline-cancel")
            .cursor(if testing { Cursor::NotAllowed } else { Cursor::Pointer }),
        spec.narrow,
    );
    let save_label = if testing { t!("board.settings.gitHostsTesting") } else { t!("board.settings.gitHostsSave") };
    let save_variant = if testing { ButtonVariant::Loading } else { ButtonVariant::Contrast };
    let on_submit = spec.on_submit;
    let save = touch_h(
        button(save_label, save_variant)
            .control_size(size)
            .disabled(!spec.can_save)
            .on_press(move |s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, on_submit(), tx))
            .build(k)
            .key("board-git-hosts-inline-save")
            .cursor(if spec.can_save { Cursor::Pointer } else { Cursor::NotAllowed }),
        spec.narrow,
    );
    let error = match spec.submit {
        Submit::Error(msg) => Some(text(msg.clone()).font(META).color(p.danger).w_full().wrap()),
        _ => None,
    };
    let footer = if spec.narrow {
        row().w_full().gap(8.0).child(cancel).child(save.grow(1.0))
    } else {
        row().w_full().gap(8.0).justify_end().child(cancel).child(save)
    };
    col().key(spec.key).w_full().gap(10.0).children(warning).child(field).children(error).child(footer)
}

fn provider_choice(p: &Pal, provider: TaskHost, selected: bool, testing: bool, narrow: bool) -> El {
    let variant = if selected { ButtonVariant::Neutral } else { ButtonVariant::GhostMuted };
    touch_h(
        button(provider.label(), variant)
            .control_size(btn_size(narrow))
            .disabled(testing)
            .on_press(move |s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SetProvider(provider), tx))
            .build(&kit(p))
            .key(format!("board-git-hosts-provider-{}", provider.key()))
            .cursor(if testing { Cursor::NotAllowed } else { Cursor::Pointer }),
        narrow,
    )
}

fn add_form(p: &Pal, draft: &AddDraft, jira: bool, narrow: bool) -> El {
    let k = &kit(p);
    let size = btn_size(narrow);
    let testing = matches!(draft.submit, Submit::Testing);
    let can_save = draft.can_save();
    let http_insecure = is_http_url(&draft.url.text);

    let providers = row()
        .key("board-git-hosts-add-providers")
        .gap(6.0)
        .center_y()
        .child(provider_choice(p, TaskHost::GitHub, draft.provider == TaskHost::GitHub, testing, narrow))
        .child(provider_choice(p, TaskHost::GitLab, draft.provider == TaskHost::GitLab, testing, narrow))
        .children(jira.then(|| provider_choice(p, TaskHost::Jira, draft.provider.is_jira(), testing, narrow)));

    let (name_ph, url_ph, token_ph, scope_copy) = copy_for(draft.provider);

    let name_field = touch_h(
        TextInput::new(&draft.name)
            .width(None)
            .disabled(testing)
            .placeholder(name_ph)
            .label(t!("board.settings.gitHostsName"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts.add_name_mut())
            .on_submit(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SubmitAdd, tx))
            .build(k)
            .key("board-git-hosts-add-name"),
        narrow,
    );
    let url_field = touch_h(
        TextInput::new(&draft.url)
            .width(None)
            .spellcheck(false)
            .disabled(testing)
            .placeholder(url_ph)
            .label(t!("board.settings.gitHostsUrl"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts.add_url_mut())
            .on_submit(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SubmitAdd, tx))
            .build(k)
            .key("board-git-hosts-add-url"),
        narrow,
    );
    let email_field = draft.provider.is_jira().then(|| {
        let field = TextInput::new(&draft.email)
            .width(None)
            .spellcheck(false)
            .disabled(testing)
            .placeholder(t!("board.settings.gitHostsEmailPlaceholder"))
            .label(t!("board.settings.gitHostsEmail"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts.add_email_mut())
            .on_submit(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SubmitAdd, tx))
            .build(k)
            .key("board-git-hosts-add-email");
        field_group(p, "board-git-hosts-add-email-group", t!("board.settings.gitHostsEmail"), touch_h(field, narrow))
    });
    let token_field = touch_h(
        TextInput::new(&draft.token)
            .secure()
            .spellcheck(false)
            .width(None)
            .disabled(testing)
            .placeholder(token_ph)
            .label(t!("board.settings.gitHostsToken"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| s.kernel.slots.get_mut(&BOARD_STATE).settings.git_hosts.add_token_mut())
            .on_submit(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SubmitAdd, tx))
            .build(k)
            .key("board-git-hosts-add-token"),
        narrow,
    );

    let http_warning = http_insecure.then(|| http_warning_banner(p, "board-git-hosts-http-warning"));
    let scope_hint = text(scope_copy).font(META).color(p.muted).w_full().wrap();

    let error = match &draft.submit {
        Submit::Error(msg) => Some(text(msg.clone()).key("board-git-hosts-add-error").font(META).color(p.danger).w_full().wrap()),
        _ => None,
    };

    let cancel = touch_h(
        button(t!("board.settings.gitHostsCancel"), ButtonVariant::Ghost)
            .control_size(size)
            .disabled(testing)
            .on_press(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::Cancel, tx))
            .build(k)
            .key("board-git-hosts-add-cancel")
            .cursor(if testing { Cursor::NotAllowed } else { Cursor::Pointer }),
        narrow,
    );
    let save_label = if testing { t!("board.settings.gitHostsTesting") } else { t!("board.settings.gitHostsSave") };
    let save_variant = if testing { ButtonVariant::Loading } else { ButtonVariant::Contrast };
    let save = touch_h(
        button(save_label, save_variant)
            .control_size(size)
            .disabled(!can_save)
            .on_press(|s: &mut App, tx: &mut Tx| source::dispatch_git_hosts(s, Event::SubmitAdd, tx))
            .build(k)
            .key("board-git-hosts-add-save")
            .cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed }),
        narrow,
    );
    let footer = if narrow {
        row().w_full().gap(8.0).child(cancel).child(save.grow(1.0))
    } else {
        row().w_full().gap(8.0).justify_end().child(cancel).child(save)
    };

    card(p, "board-settings-git-hosts-add-form")
        .child(text(t!("board.settings.gitHostsAdd")).font(NAME).color(p.text))
        .child(field_group(p, "board-git-hosts-add-provider-group", t!("board.settings.gitHostsProvider"), providers))
        .child(field_group(p, "board-git-hosts-add-name-group", t!("board.settings.gitHostsName"), name_field))
        .child(field_group(p, "board-git-hosts-add-url-group", t!("board.settings.gitHostsUrl"), url_field))
        .children(http_warning)
        .children(email_field)
        .child(
            field_group(p, "board-git-hosts-add-token-group", t!("board.settings.gitHostsToken"), token_field)
                .child(scope_hint),
        )
        .children(error)
        .child(footer)
}
