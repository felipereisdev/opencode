//! Settings › Board › Connections: the GitHub, GitLab and Jira connections of board tasks.
//! Models the list load and inline add/rename/replace-token/remove lifecycle as an explicit
//! state machine (`step(&mut State, Event) -> Option<Effect>`).

pub mod view;

use opencode_kit::model::{GitHostConnection, TaskHost};
use rune::TextEdit;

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
    /// Who signs in to Jira with the token; the others go by the token alone.
    pub email: TextEdit,
    pub token: TextEdit,
    pub submit: Submit,
}

impl AddDraft {
    /// What [`Event::SubmitAdd`] sends, once every field its provider needs is filled.
    fn create(&self) -> Option<Effect> {
        let word = |field: &TextEdit| Some(field.text.trim().to_owned()).filter(|word| !word.is_empty());
        let email = if self.provider.is_jira() { Some(word(&self.email)?) } else { None };
        Some(Effect::Create { provider: self.provider, name: word(&self.name)?, url: word(&self.url)?, email, token: word(&self.token)? })
    }

    pub fn can_save(&self) -> bool {
        self.submit != Submit::Testing && self.create().is_some()
    }
}

impl Default for AddDraft {
    fn default() -> Self {
        Self {
            provider: TaskHost::GitHub,
            name: TextEdit::default(),
            url: TextEdit::new(DEFAULT_GITHUB_URL),
            email: TextEdit::default(),
            token: TextEdit::default(),
            submit: Submit::Editing,
        }
    }
}

/// Which inline editor or mutation is active in the Connections section.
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

    fn add_email_mut(&mut self) -> &mut TextEdit {
        match &mut self.editor {
            Editor::Adding(d) => { Self::clear_error(&mut d.submit); &mut d.email }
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
    Create { provider: TaskHost, name: String, url: String, email: Option<String>, token: String },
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
            } else if provider != TaskHost::GitHub && cur == DEFAULT_GITHUB_URL {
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
            let effect = draft.create()?;
            draft.submit = Submit::Testing;
            Some(effect)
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
