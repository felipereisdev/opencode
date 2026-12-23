//! Settings › Board › Git hosts: unified GitHub and GitLab connections for board tasks.
//! Models the list load and inline add/rename/replace-token/remove lifecycle as an explicit
//! state machine (`step(&mut State, Event) -> Option<Effect>`).

use opencode_feature_settings::{list, section as settings_section};
use opencode_i18n::t;
use opencode_kit::model::{GitHostConnection, TaskHost};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Cursor, El, TextEdit, TextStyle, Tx, col, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Loader, TextInput};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::{BOARD_STATE, source};

const NAME: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const HINT: TextStyle = TextStyle::new(13.0, 440.0).lh(18.0).tracking(-0.04);
const META: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(-0.02);
const BADGE: TextStyle = TextStyle::new(11.0, 530.0).lh(16.0);
const LABEL: TextStyle = TextStyle::new(12.0, 530.0).lh(16.0);
const MONO: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).mono();
const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

const DEFAULT_GITHUB_URL: &str = "https://github.com";

/// Load lifecycle for the active server's git host connections.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Load {
    #[default]
    Idle,
    Loading,
    Loaded(Vec<GitHostConnection>),
    Failed(String),
}

/// Submission phase of an active inline form.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Submit {
    #[default]
    Editing,
    Testing,
    Error(String),
}

/// Form fields for adding a new git host, boxed so [`Editor`] stays compact.
pub struct AddDraft {
    pub provider: TaskHost,
    pub name: TextEdit,
    pub url: TextEdit,
    pub token: TextEdit,
    pub submit: Submit,
}

impl Default for AddDraft {
    fn default() -> Self {
        Self {
            provider: TaskHost::GitHub,
            name: TextEdit::default(),
            url: TextEdit::new(DEFAULT_GITHUB_URL),
            token: TextEdit::default(),
            submit: Submit::Editing,
        }
    }
}

/// Which inline editor or mutation is active in the Git hosts section.
#[derive(Default)]
pub enum Editor {
    #[default]
    Closed,
    Adding(Box<AddDraft>),
    Renaming {
        id: String,
        name: TextEdit,
        submit: Submit,
    },
    ReplacingToken {
        id: String,
        token: TextEdit,
        submit: Submit,
    },
    Removing {
        id: String,
    },
}

#[derive(Default)]
pub struct State {
    pub load: Load,
    pub editor: Editor,
    spare: TextEdit,
}

impl State {
    /// Whether any git host mutation is currently in flight.
    pub fn is_busy(&self) -> bool {
        match &self.editor {
            Editor::Adding(draft) => matches!(draft.submit, Submit::Testing),
            Editor::Renaming { submit, .. } | Editor::ReplacingToken { submit, .. } => {
                matches!(submit, Submit::Testing)
            }
            Editor::Removing { .. } => true,
            Editor::Closed => false,
        }
    }

    fn clear_error(submit: &mut Submit) {
        if matches!(submit, Submit::Error(_)) {
            *submit = Submit::Editing;
        }
    }

    fn add_name_mut(&mut self) -> &mut TextEdit {
        match &mut self.editor {
            Editor::Adding(d) => { Self::clear_error(&mut d.submit); &mut d.name }
            _ => &mut self.spare,
        }
    }

    fn add_url_mut(&mut self) -> &mut TextEdit {
        match &mut self.editor {
            Editor::Adding(d) => { Self::clear_error(&mut d.submit); &mut d.url }
            _ => &mut self.spare,
        }
    }

    fn add_token_mut(&mut self) -> &mut TextEdit {
        match &mut self.editor {
            Editor::Adding(d) => { Self::clear_error(&mut d.submit); &mut d.token }
            _ => &mut self.spare,
        }
    }

    fn rename_mut(&mut self) -> &mut TextEdit {
        match &mut self.editor {
            Editor::Renaming { name, submit, .. } => { Self::clear_error(submit); name }
            _ => &mut self.spare,
        }
    }

    fn replace_token_mut(&mut self) -> &mut TextEdit {
        match &mut self.editor {
            Editor::ReplacingToken { token, submit, .. } => { Self::clear_error(submit); token }
            _ => &mut self.spare,
        }
    }
}

pub enum Event {
    LoadRequested,
    Loaded(Result<Vec<GitHostConnection>, String>),
    OpenAdd,
    SetProvider(TaskHost),
    OpenRename { id: String, current_name: String },
    OpenReplaceToken { id: String },
    Cancel,
    SubmitAdd,
    SubmitRename,
    SubmitReplaceToken,
    RequestRemove { id: String },
    Saved(Result<GitHostConnection, String>),
    Removed { id: String, res: Result<(), String> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    Fetch,
    Create { provider: TaskHost, name: String, url: String, token: String },
    Rename { id: String, name: String },
    ReplaceToken { id: String, token: String },
    Remove { id: String },
}

/// Pure state transition function; the caller runs any returned [`Effect`].
pub fn step(state: &mut State, event: Event) -> Option<Effect> {
    match event {
        Event::LoadRequested => {
            if !matches!(state.load, Load::Idle | Load::Failed(_)) {
                return None;
            }
            state.load = Load::Loading;
            Some(Effect::Fetch)
        }
        Event::Loaded(res) => {
            state.load = match res {
                Ok(list) => Load::Loaded(list),
                Err(msg) => Load::Failed(msg),
            };
            None
        }
        Event::OpenAdd => {
            if state.is_busy() {
                return None;
            }
            state.editor = Editor::Adding(Box::default());
            None
        }
        Event::SetProvider(provider) => {
            let Editor::Adding(draft) = &mut state.editor else { return None };
            if matches!(draft.submit, Submit::Testing) || draft.provider == provider {
                return None;
            }
            draft.provider = provider;
            State::clear_error(&mut draft.submit);
            let cur = draft.url.text.trim();
            if provider == TaskHost::GitHub && cur.is_empty() {
                draft.url = TextEdit::new(DEFAULT_GITHUB_URL);
            } else if provider == TaskHost::GitLab && cur == DEFAULT_GITHUB_URL {
                draft.url = TextEdit::default();
            }
            None
        }
        Event::OpenRename { id, current_name } => {
            if state.is_busy() {
                return None;
            }
            state.editor = Editor::Renaming { id, name: TextEdit::new(&current_name), submit: Submit::Editing };
            None
        }
        Event::OpenReplaceToken { id } => {
            if state.is_busy() {
                return None;
            }
            state.editor = Editor::ReplacingToken { id, token: TextEdit::default(), submit: Submit::Editing };
            None
        }
        Event::Cancel => {
            if state.is_busy() {
                return None;
            }
            state.editor = Editor::Closed;
            None
        }
        Event::SubmitAdd => {
            let Editor::Adding(draft) = &mut state.editor else { return None };
            if matches!(draft.submit, Submit::Testing) {
                return None;
            }
            let (name, url, token) = (
                draft.name.text.trim().to_owned(),
                draft.url.text.trim().to_owned(),
                draft.token.text.trim().to_owned(),
            );
            if name.is_empty() || url.is_empty() || token.is_empty() {
                return None;
            }
            draft.submit = Submit::Testing;
            Some(Effect::Create { provider: draft.provider, name, url, token })
        }
        Event::SubmitRename => {
            let Editor::Renaming { id, name, submit } = &mut state.editor else { return None };
            if matches!(submit, Submit::Testing) {
                return None;
            }
            let name = name.text.trim().to_owned();
            if name.is_empty() {
                return None;
            }
            *submit = Submit::Testing;
            Some(Effect::Rename { id: id.clone(), name })
        }
        Event::SubmitReplaceToken => {
            let Editor::ReplacingToken { id, token, submit } = &mut state.editor else { return None };
            if matches!(submit, Submit::Testing) {
                return None;
            }
            let token = token.text.trim().to_owned();
            if token.is_empty() {
                return None;
            }
            *submit = Submit::Testing;
            Some(Effect::ReplaceToken { id: id.clone(), token })
        }
        Event::RequestRemove { id } => {
            if state.is_busy() {
                return None;
            }
            state.editor = Editor::Removing { id: id.clone() };
            Some(Effect::Remove { id })
        }
        Event::Saved(res) => {
            match res {
                Ok(conn) => {
                    if let Load::Loaded(list) = &mut state.load {
                        if let Some(existing) = list.iter_mut().find(|c| c.id == conn.id) {
                            *existing = conn;
                        } else {
                            list.push(conn);
                        }
                    }
                    state.editor = Editor::Closed;
                }
                Err(msg) => match &mut state.editor {
                    Editor::Adding(draft) => draft.submit = Submit::Error(msg),
                    Editor::Renaming { submit, .. } | Editor::ReplacingToken { submit, .. } => {
                        *submit = Submit::Error(msg)
                    }
                    Editor::Closed | Editor::Removing { .. } => {}
                },
            }
            None
        }
        Event::Removed { id, res } => {
            if res.is_ok()
                && let Load::Loaded(list) = &mut state.load
            {
                list.retain(|c| c.id != id);
            }
            if matches!(&state.editor, Editor::Removing { id: cur } if cur == &id) {
                state.editor = Editor::Closed;
            }
            None
        }
    }
}

/// The Settings › Board › Git hosts section.
pub fn section(s: &App, p: &Pal) -> El {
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
        Load::Loaded(connections) => loaded_body(p, connections, st, narrow),
    };
    let content = col()
        .w_full()
        .gap(12.0)
        .child(text(t!("board.settings.gitHostsHint")).font(HINT).color(p.muted).w_full().wrap())
        .child(body);
    settings_section(p, t!("board.settings.gitHosts"), content).key("board-settings-git-hosts")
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

fn loaded_body(p: &Pal, connections: &[GitHostConnection], st: &State, narrow: bool) -> El {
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
        out = out.child(add_form(p, draft, narrow));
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
        heading = heading.child(text(format!("@{}", conn.username)).font(META).color(p.muted));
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

fn add_form(p: &Pal, draft: &AddDraft, narrow: bool) -> El {
    let k = &kit(p);
    let size = btn_size(narrow);
    let testing = matches!(draft.submit, Submit::Testing);
    let can_save = !testing
        && !draft.name.text.trim().is_empty()
        && !draft.url.text.trim().is_empty()
        && !draft.token.text.trim().is_empty();
    let http_insecure = is_http_url(&draft.url.text);

    let providers = row()
        .key("board-git-hosts-add-providers")
        .gap(6.0)
        .center_y()
        .child(provider_choice(p, TaskHost::GitHub, draft.provider == TaskHost::GitHub, testing, narrow))
        .child(provider_choice(p, TaskHost::GitLab, draft.provider == TaskHost::GitLab, testing, narrow));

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
        .child(
            field_group(p, "board-git-hosts-add-token-group", t!("board.settings.gitHostsToken"), token_field)
                .child(scope_hint),
        )
        .children(error)
        .child(footer)
}
