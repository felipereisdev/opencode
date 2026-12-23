//! Scenes of the import dialog and of Settings › Board › Projects.

use opencode_kit::model::{GitHostConnection, ProjectRepository, TaskAuthor, TaskHost, TaskIssue, TaskSource};
use rune::TextEdit;

use crate::App;

use crate::surfaces::board::git_hosts::{Load, Submit};
use super::{Failure, Import, Listed, More, Phase, Run};
use crate::surfaces::board::projects::{Editor, Repository};
use crate::surfaces::board::{BOARD_STATE, SettingsTab, story};

fn issue(number: u64, title: &str, labels: &[&str], author: &str, comments: u64, task: Option<&str>) -> TaskIssue {
    TaskIssue {
        number,
        title: title.to_owned(),
        url: format!("https://github.com/acme/lumen/issues/{number}"),
        labels: labels.iter().map(|label| (*label).to_owned()).collect(),
        author: Some(author.to_owned()),
        comments,
        task_id: task.map(str::to_owned),
    }
}

fn issues() -> Vec<TaskIssue> {
    vec![
        issue(482, "Checkout fails when the cart holds a gift card and a coupon", &["bug", "checkout"], "mona", 6, None),
        issue(479, "Dark mode for the invoices page", &["enhancement"], "hubot", 0, None),
        issue(471, "Webhook deliveries are lost while a receiver restarts, and nothing in the dashboard says which ones were dropped or when they will be sent again", &["bug", "webhooks", "needs-triage", "customer-reported"], "octocat", 14, None),
        issue(468, "Export invoices as CSV", &["enhancement"], "mona", 1, Some("tsk_b")),
        issue(455, "Document the rate limits", &["documentation"], "hubot", 2, None),
        issue(431, "Upgrade the payment SDK", &[], "octocat", 0, None),
    ]
}

fn setup(s: &mut App, phase: Phase) {
    story::setup_default(s);
    crate::session::meta::flags::set_fixture(s, None, super::FLAG, true);
    let directory = s.projects.first().map(|project| project.directory.clone()).unwrap_or_default();
    let mut import = Import::new(directory);
    if !matches!(phase, Phase::Loading | Phase::NoRepository(_) | Phase::Failed(_)) {
        import.repository = Some((TaskHost::GitHub, "acme/lumen".to_owned()));
        import.labels = ["bug", "documentation", "enhancement"].map(str::to_owned).to_vec();
    }
    import.phase = phase;
    s.kernel.slots.get_mut(&BOARD_STATE).import = Some(Box::new(import));
}

/// The board with its Import button.
pub(in crate::surfaces) fn setup_offered(s: &mut App) {
    setup(s, Phase::Loading);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.import = None;
    if let Some(task) = st.tasks.iter_mut().find(|task| task.id == "tsk_a") {
        task.source = Some(source());
    }
}

pub(in crate::surfaces) fn setup_list(s: &mut App) {
    setup(s, Phase::Listed(Listed { issues: issues(), picked: [482, 471].into(), more: More::Next(2) }));
}

pub(in crate::surfaces) fn setup_loading(s: &mut App) {
    setup(s, Phase::Loading);
}

pub(in crate::surfaces) fn setup_empty(s: &mut App) {
    setup(s, Phase::Listed(Listed::default()));
}

pub(in crate::surfaces) fn setup_no_repository(s: &mut App) {
    let message = "This project's origin remote is not on a saved git host. Choose its repository in Settings › Board › Projects.";
    setup(s, Phase::NoRepository(message.to_owned()));
}

pub(in crate::surfaces) fn setup_failed(s: &mut App) {
    setup(s, Phase::Failed("GitHub refused the token for acme/lumen. Fine-grained tokens need read access to Issues.".to_owned()));
}

pub(in crate::surfaces) fn setup_importing(s: &mut App) {
    let mut waiting = issues();
    waiting.truncate(3);
    let current = waiting.remove(1);
    setup(s, Phase::Importing(Run { current, waiting, imported: 1, failed: Vec::new() }));
}

pub(in crate::surfaces) fn setup_partial(s: &mut App) {
    let failed = vec![Failure {
        number: 471,
        title: issues()[2].title.clone(),
        reason: "Could not reach https://github.com. Check the address, VPN connection, or network settings.".to_owned(),
    }];
    setup(s, Phase::Finished { imported: 2, failed });
}

fn source() -> TaskSource {
    TaskSource { host: TaskHost::GitHub, project: "acme/lumen".to_owned(), number: 482, url: "https://github.com/acme/lumen/issues/482".to_owned() }
}

/// An imported task's page: the link to its issue, and a comment by someone there.
pub(in crate::surfaces) fn setup_detail(s: &mut App) {
    story::setup_detail_comments(s);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    let Some(detail) = st.detail.as_mut() else { return };
    let id = detail.id.clone();
    if let Some(comment) = detail.comments.first_mut() {
        comment.author = TaskAuthor::External;
        comment.author_name = Some("mona".to_owned());
    }
    if let Some(task) = st.tasks.iter_mut().find(|task| task.id == id) {
        task.source = Some(source());
    }
}

fn hosts() -> Vec<GitHostConnection> {
    let host = |id: &str, provider, name: &str, url: &str| GitHostConnection {
        id: id.to_owned(),
        provider,
        name: name.to_owned(),
        url: url.to_owned(),
        username: "octocat".to_owned(),
    };
    vec![
        host("ghc_1", TaskHost::GitHub, "GitHub", "https://github.com"),
        host("ghc_2", TaskHost::GitLab, "Work GitLab", "https://git.corp.example"),
    ]
}

fn setup_projects(s: &mut App, hosts: Vec<GitHostConnection>, editor: impl FnOnce(String) -> Editor) {
    story::setup_settings(s);
    let ids: Vec<String> = s.used_projects().into_iter().map(|project| project.id.clone()).collect();
    let repository = |connection: &str, project: &str| ProjectRepository { connection_id: connection.to_owned(), project: project.to_owned() };
    let states = [
        Repository::Detected(repository("ghc_1", "acme/lumen")),
        Repository::Chosen(repository("ghc_2", "platform/billing/invoices")),
        Repository::Missing,
        Repository::Loading,
        Repository::Failed("Could not reach https://git.corp.example. Check the address, VPN connection, or network settings.".to_owned()),
    ];
    let first = ids.first().cloned().unwrap_or_default();
    let settings = &mut s.kernel.slots.get_mut(&BOARD_STATE).settings;
    settings.tab = SettingsTab::Projects;
    let missing = hosts.is_empty();
    settings.git_hosts.load = Load::Loaded(hosts);
    settings.projects.repositories =
        ids.into_iter().zip(states.into_iter().cycle()).map(|(id, state)| (id, if missing { Repository::Missing } else { state })).collect();
    settings.projects.editor = editor(first);
}

pub(in crate::surfaces) fn setup_projects_list(s: &mut App) {
    setup_projects(s, hosts(), |_| Editor::Closed);
}

pub(in crate::surfaces) fn setup_projects_choosing(s: &mut App) {
    setup_projects(s, hosts(), |project| Editor::Choosing {
        project,
        connection: "ghc_1".to_owned(),
        repository: Box::new(TextEdit::new("acme/lumen-upstream")),
        submit: Submit::Error("acme/lumen-upstream was not found on GitHub, or the token cannot read it.".to_owned()),
    });
}

pub(in crate::surfaces) fn setup_projects_no_hosts(s: &mut App) {
    setup_projects(s, Vec::new(), |project| Editor::Choosing {
        project,
        connection: String::new(),
        repository: Box::default(),
        submit: Submit::Editing,
    });
}
