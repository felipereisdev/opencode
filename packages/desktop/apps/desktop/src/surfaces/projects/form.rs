//! The project form, new or saved: its name, what it is, and its repositories, each with the branch
//! tasks start from and the GitHub or GitLab repository behind it, and the task provider its issues are
//! in. One explicit machine (`step(&mut Form, Event) -> Effects`); [`super::dialog`] draws it.

use opencode_kit::model::{ProjectRepository, RegisteredProject, RegisteredRepository, RepositoryInspection};
use opencode_kit::registered_projects::{RegisteredProjectInput, RepositoryInput};
use rune::TextEdit;

pub struct Form {
    /// The project being edited; `None` adds one.
    pub id: Option<String>,
    pub name: TextEdit,
    pub description: TextEdit,
    pub repositories: Vec<Entry>,
    pub tracker: Tracker,
    saved_tracker: Option<ProjectRepository>,
    pub phase: Phase,
    /// Numbers the repositories, so an answer finds the one it is for.
    next: u64,
    spare: TextEdit,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Editing,
    Saving,
    /// The server refused it, or a folder was added twice.
    Refused(String),
}

/// One repository of the form.
pub struct Entry {
    pub key: u64,
    pub directory: String,
    pub name: String,
    pub read: Read,
    /// The branch tasks start from.
    pub base: Option<String>,
    pub source: Source,
    saved: Option<RegisteredRepository>,
}

/// What is known of a repository's folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Read {
    Loading,
    Ready(RepositoryInspection),
    Failed(String),
}

/// The repository on a git host its issues and pull requests are of.
pub enum Source {
    /// The one `origin` points at.
    Origin,
    /// One the person writes, on a saved host.
    Chosen { connection: String, project: Box<TextEdit> },
}

/// The task provider whose issues can be imported, besides those of the repositories.
#[derive(Default)]
pub enum Tracker {
    #[default]
    None,
    /// The repository or project the person writes, on a saved connection of any provider.
    Linked { connection: String, project: Box<TextEdit> },
}

impl Tracker {
    fn of(saved: &ProjectRepository) -> Self {
        Self::Linked { connection: saved.connection_id.clone(), project: Box::new(TextEdit::new(&saved.project)) }
    }

    fn value(&self) -> Option<ProjectRepository> {
        let Self::Linked { connection, project } = self else { return None };
        Some(ProjectRepository { connection_id: connection.clone(), project: project.text.trim().to_owned() })
    }

    fn unwritten(&self) -> bool {
        matches!(self, Self::Linked { project, .. } if project.text.trim().is_empty())
    }
}

pub enum Event {
    /// A folder was chosen.
    Picked(String),
    Inspected { key: u64, res: Result<RepositoryInspection, String> },
    Retry(u64),
    Remove(u64),
    PickBase { key: u64, branch: String },
    /// Writes another repository, on host `connection` when none is written yet.
    ChooseSource { key: u64, connection: String },
    UseOrigin(u64),
    /// Another provider was picked, by one of its connections; `None` goes back to the repositories alone.
    PickTracker(Option<String>),
    /// Another account of the same provider.
    PickTrackerAccount(String),
    Submit,
    Saved(Result<(), String>),
    Close,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    Inspect { key: u64, directory: String },
    Save { id: Option<String>, input: RegisteredProjectInput },
    Close,
}

impl Entry {
    fn new(key: u64, directory: String) -> Self {
        let name = opencode_feature_projects::folder_name(&directory);
        Self { key, directory, name, read: Read::Loading, base: None, source: Source::Origin, saved: None }
    }

    fn of(key: u64, saved: &RegisteredRepository) -> Self {
        Self {
            key,
            directory: saved.directory.clone(),
            name: saved.name.clone(),
            read: Read::Loading,
            base: saved.base.clone(),
            source: saved.source.as_ref().map_or(Source::Origin, |to| Source::Chosen {
                connection: to.connection_id.clone(),
                project: Box::new(TextEdit::new(&to.project)),
            }),
            saved: Some(saved.clone()),
        }
    }

    fn chosen(&self) -> Option<ProjectRepository> {
        let Source::Chosen { connection, project } = &self.source else { return None };
        let path = project.text.trim();
        (!path.is_empty() && !connection.is_empty()).then(|| ProjectRepository { connection_id: connection.clone(), project: path.to_owned() })
    }

    /// Whether it is as the server has it, which its folder need not be there for.
    fn untouched(&self) -> bool {
        self.saved.as_ref().is_some_and(|saved| saved.base == self.base && saved.source == self.chosen())
    }

    fn input(&self) -> RepositoryInput {
        let source = (!self.untouched()).then(|| self.chosen());
        RepositoryInput { directory: self.directory.clone(), base: self.base.clone(), source }
    }
}

impl Form {
    pub fn new() -> Self {
        let mut name = TextEdit::default();
        name.focused = true;
        Self {
            id: None,
            name,
            description: TextEdit::default(),
            repositories: Vec::new(),
            tracker: Tracker::None,
            saved_tracker: None,
            phase: Phase::Editing,
            next: 0,
            spare: TextEdit::default(),
        }
    }

    /// The saved project's form, and the reads of its folders.
    pub fn edit(project: &RegisteredProject) -> (Self, Vec<Effect>) {
        let repositories: Vec<Entry> = (0..).zip(&project.repositories).map(|(key, saved)| Entry::of(key, saved)).collect();
        let effects = repositories.iter().map(|entry| Effect::Inspect { key: entry.key, directory: entry.directory.clone() }).collect();
        let next = project.repositories.len() as u64;
        let form = Self {
            id: Some(project.id.clone()),
            name: TextEdit::new(&project.name),
            description: TextEdit::new(&project.description),
            repositories,
            tracker: project.tracker.as_ref().map_or(Tracker::None, Tracker::of),
            saved_tracker: project.tracker.clone(),
            next,
            ..Self::new()
        };
        (form, effects)
    }

    /// The name a new project takes when none is written: its first repository's folder.
    pub fn suggested_name(&self) -> Option<&str> {
        self.repositories.first().map(|entry| entry.name.as_str())
    }

    pub fn saving(&self) -> bool {
        self.phase == Phase::Saving
    }

    pub fn can_save(&self) -> bool {
        let named = self.id.is_none() || !self.name.text.trim().is_empty();
        let ready = |entry: &Entry| matches!(entry.read, Read::Ready(_)) || entry.untouched();
        !self.saving() && named && !self.tracker.unwritten() && !self.repositories.is_empty() && self.repositories.iter().all(ready)
    }

    /// The field where repository `key`'s path on its host is written.
    pub fn source_mut(&mut self, key: u64) -> &mut TextEdit {
        match self.repositories.iter_mut().find(|entry| entry.key == key).map(|entry| &mut entry.source) {
            Some(Source::Chosen { project, .. }) => project,
            _ => &mut self.spare,
        }
    }

    /// The field where the task provider's repository or project is written.
    pub fn tracker_mut(&mut self) -> &mut TextEdit {
        match &mut self.tracker {
            Tracker::Linked { project, .. } => project,
            Tracker::None => &mut self.spare,
        }
    }

    fn entry(&mut self, key: u64) -> Option<&mut Entry> {
        self.repositories.iter_mut().find(|entry| entry.key == key)
    }

    fn input(&self) -> RegisteredProjectInput {
        let tracker = self.tracker.value();
        RegisteredProjectInput {
            name: self.name.text.trim().to_owned(),
            description: self.description.text.trim().to_owned(),
            repositories: self.repositories.iter().map(Entry::input).collect(),
            tracker: (tracker != self.saved_tracker).then_some(tracker),
        }
    }
}

/// Pure state transition; the caller runs the returned [`Effect`]s in order.
pub fn step(form: &mut Form, event: Event) -> Vec<Effect> {
    match event {
        Event::Saved(Ok(())) | Event::Close => vec![Effect::Close],
        Event::Saved(Err(message)) => {
            form.phase = Phase::Refused(message);
            Vec::new()
        }
        Event::Inspected { key, res } => {
            inspected(form, key, res);
            Vec::new()
        }
        // What is being saved stays as it was sent.
        _ if form.saving() => Vec::new(),
        Event::Picked(directory) => {
            let key = form.next;
            form.next += 1;
            form.phase = Phase::Editing;
            form.repositories.push(Entry::new(key, directory.clone()));
            vec![Effect::Inspect { key, directory }]
        }
        Event::Retry(key) => {
            let Some(entry) = form.entry(key) else { return Vec::new() };
            entry.read = Read::Loading;
            vec![Effect::Inspect { key, directory: entry.directory.clone() }]
        }
        Event::Remove(key) => {
            form.repositories.retain(|entry| entry.key != key);
            form.phase = Phase::Editing;
            Vec::new()
        }
        Event::PickBase { key, branch } => {
            if let Some(entry) = form.entry(key) {
                entry.base = Some(branch);
            }
            Vec::new()
        }
        Event::ChooseSource { key, connection } => {
            if let Some(entry) = form.entry(key) {
                choose(entry, connection);
            }
            Vec::new()
        }
        Event::UseOrigin(key) => {
            if let Some(entry) = form.entry(key) {
                entry.source = Source::Origin;
            }
            Vec::new()
        }
        // One provider's project says nothing to another.
        Event::PickTracker(to) => {
            form.tracker = to.map_or(Tracker::None, |connection| Tracker::Linked { connection, project: Box::default() });
            Vec::new()
        }
        Event::PickTrackerAccount(to) => {
            if let Tracker::Linked { connection, .. } = &mut form.tracker {
                *connection = to;
            }
            Vec::new()
        }
        Event::Submit => {
            if !form.can_save() {
                return Vec::new();
            }
            form.phase = Phase::Saving;
            vec![Effect::Save { id: form.id.clone(), input: form.input() }]
        }
    }
}

/// Changes the host, or starts writing from the repository `origin` points at.
fn choose(entry: &mut Entry, to: String) {
    if let Source::Chosen { connection, .. } = &mut entry.source {
        *connection = to;
        return;
    }
    let detected = if let Read::Ready(found) = &entry.read { found.detected.as_ref() } else { None };
    entry.source = detected.map_or_else(
        || Source::Chosen { connection: to, project: Box::default() },
        |found| Source::Chosen { connection: found.connection_id.clone(), project: Box::new(TextEdit::new(&found.project)) },
    );
}

fn inspected(form: &mut Form, key: u64, res: Result<RepositoryInspection, String>) {
    let found = match res {
        Ok(found) => found,
        Err(message) => {
            if let Some(entry) = form.entry(key) {
                entry.read = Read::Failed(message);
            }
            return;
        }
    };
    // Two folders of one repository, such as a folder inside the other.
    let twice = form.repositories.iter().any(|entry| {
        let project = match &entry.read {
            Read::Ready(other) => &other.project_id,
            Read::Loading | Read::Failed(_) => entry.saved.as_ref().map_or(&entry.directory, |saved| &saved.project_id),
        };
        entry.key != key && *project == found.project_id
    });
    if twice {
        form.repositories.retain(|entry| entry.key != key);
        form.phase = Phase::Refused(opencode_i18n::t!("projects.form.repeated", name = found.name).to_owned());
        return;
    }
    let Some(entry) = form.entry(key) else { return };
    entry.directory.clone_from(&found.directory);
    if entry.saved.is_none() {
        entry.name.clone_from(&found.name);
    }
    entry.base = entry.base.take().or_else(|| found.base.clone());
    entry.read = Read::Ready(found);
}
