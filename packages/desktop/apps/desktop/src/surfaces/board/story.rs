//! Board scenes: one task in every state, so the columns and the stage trail can be checked
//! with `--scene board --snap`.

use opencode_kit::model::{
    GitHostConnection, SubtaskState, TaskAttachment, TaskAuthor, TaskComment, TaskHost, TaskInfo, TaskKind, TaskMode, TaskPull,
    TaskPullRequestChecks, TaskPullRequestState, TaskRepository, TaskRun, TaskSizing, TaskStage, TaskStageState as S, TaskStatus,
    TaskSubtask, TaskUsage, Tokens,
};
use opencode_kit::servers::ServerKey;

use crate::{App, Route};

use super::BOARD_STATE;
use super::source::Fetch;

fn task(id: &str, title: &str, project: (&str, &str), status: TaskStatus, stage: Option<TaskStage>, stages: [S; 4]) -> TaskInfo {
    TaskInfo {
        id: id.to_owned(),
        project_id: project.0.to_owned(),
        directory: project.1.to_owned(),
        title: title.to_owned(),
        description: None,
        kind: None,
        status,
        stage,
        stages,
        position: 0,
        session_id: (status != TaskStatus::Todo).then(|| format!("ses_{id}")),
        worktree: None,
        project: None,
        repositories: vec![TaskRepository {
            branch: (status != TaskStatus::Todo).then(|| format!("opencode/{id}")),
            pull: (status == TaskStatus::Done).then(|| github(412, None, None, 0)),
            ..repository(project.1, None)
        }],
        source: None,
        error: (status == TaskStatus::Failed).then(|| "The review stage failed: tests still fail in checkout.test.ts".to_owned()),
        model: None,
        describe: None,
        sizing: None,
        run: None,
        plan: None,
        subtasks: Vec::new(),
        depends_on: Vec::new(),
        comments: 0,
        attachments: 0,
        usage: None,
        updated: 0,
    }
}

/// A repository of a task, in `directory`; `selected` is what the plan decided of it.
fn repository(directory: &str, selected: Option<bool>) -> TaskRepository {
    TaskRepository {
        name: directory.rsplit('/').next().unwrap_or_default().to_owned(),
        directory: directory.to_owned(),
        project_id: format!("prj_{directory}"),
        base: Some("dev".to_owned()),
        branch: None,
        worktree: None,
        selected,
        pull: None,
    }
}

/// A pull request on GitHub, last read at `checked` (0: never).
fn github(number: u64, state: Option<TaskPullRequestState>, checks: Option<TaskPullRequestChecks>, checked: i64) -> TaskPull {
    TaskPull {
        url: format!("https://github.com/acme/lumen/pull/{number}"),
        number: Some(number),
        draft: false,
        host: TaskHost::GitHub,
        state,
        checks,
        changes_requested: false,
        checked_at: (checked > 0).then_some(checked),
        needs_attention: false,
    }
}

/// Puts `pull` on a task's only repository.
fn publish(task: &mut TaskInfo, pull: TaskPull) {
    if let Some(repository) = task.repositories.first_mut() {
        repository.pull = Some(pull);
    }
}

fn usage(cost: f64, input: u64, output: u64, reasoning: u64, cache_read: u64, cache_write: u64) -> Option<TaskUsage> {
    Some(TaskUsage {
        cost,
        tokens: Tokens { input, output, reasoning, cache_read, cache_write },
    })
}

pub(in crate::surfaces) fn setup_default(s: &mut App) {
    crate::scenes::open_scene(s);
    s.finish_stream();
    crate::scenes::side_tabs(s);
    *s.route = Route::Board;
    let projects: Vec<(String, String)> = s.projects.iter().map(|p| (p.id.clone(), p.directory.clone())).collect();
    let pick = |i: usize| projects.get(i % projects.len().max(1)).map_or(("prj", "/workspace/lumen"), |(id, dir)| (id.as_str(), dir.as_str()));
    use TaskStatus as T;
    let now = *s.now_ms;
    let mut tasks = vec![
        task("tsk_a", "Add rate limiting to the public API", pick(0), T::Todo, None, [S::Pending; 4]),
        task("tsk_b", "Export invoices as CSV", pick(1), T::Queued, None, [S::Pending; 4]),
        task("tsk_c", "Fix flaky checkout test on CI", pick(0), T::Running, Some(TaskStage::Plan), [S::Running, S::Pending, S::Pending, S::Pending]),
        task("tsk_d", "Migrate settings page to the new form components", pick(1), T::AwaitingPlan, Some(TaskStage::Implement), [S::Succeeded, S::Pending, S::Pending, S::Pending]),
        task("tsk_e", "Cache project icons between launches", pick(0), T::Running, Some(TaskStage::Implement), [S::Succeeded, S::Running, S::Pending, S::Pending]),
        task("tsk_f", "Retry webhook deliveries with backoff", pick(1), T::Failed, Some(TaskStage::Review), [S::Succeeded, S::Succeeded, S::Failed, S::Pending]),
        task("tsk_g", "Show branch name in the session header", pick(0), T::AwaitingPublish, None, [S::Succeeded; 4]),
        task("tsk_pr_pending", "Stream tool progress in the mobile header", pick(0), T::Done, None, [S::Succeeded; 4]),
        task("tsk_pr_pass", "Add keyboard shortcut to toggle the board", pick(1), T::Done, None, [S::Succeeded; 4]),
        task("tsk_pr_fix", "Handle 429 rate-limit headers on retry", pick(0), T::Running, None, [S::Succeeded; 4]),
        task("tsk_pr_attn", "Preserve filter state across sidebar reloads", pick(1), T::Done, None, [S::Succeeded; 4]),
        task("tsk_pr_merged", "Normalize trailing slashes in remote URLs", pick(0), T::Done, None, [S::Succeeded; 4]),
        task("tsk_pr_closed", "Switch audit export to NDJSON format", pick(1), T::Done, None, [S::Succeeded; 4]),
        task("tsk_h", "Remove the legacy onboarding flow", pick(1), T::Done, None, [S::Succeeded; 4]),
        task("tsk_k", "Export pipeline metrics to Prometheus", pick(0), T::Done, None, [S::Succeeded; 4]),
        task("tsk_i", "Rename the health check endpoint", pick(0), T::Running, None, [S::Pending; 4]),
    ];
    for task in &mut tasks {
        task.kind = match task.id.as_str() {
            "tsk_a" | "tsk_g" => Some(TaskKind::Feature),
            "tsk_c" | "tsk_f" => Some(TaskKind::Bug),
            "tsk_d" | "tsk_e" => Some(TaskKind::Improvement),
            _ => None,
        };
        task.usage = match task.id.as_str() {
            "tsk_b" => usage(0.004, 1_200, 320, 0, 4_800, 150),
            "tsk_c" => usage(0.42, 12_400, 2_850, 4_100, 31_200, 890),
            "tsk_d" => usage(0.0, 42_180, 8_420, 12_300, 118_500, 1_050),
            "tsk_e" => usage(2.18, 64_300, 14_920, 18_400, 215_600, 3_480),
            "tsk_f" => usage(1.05, 28_400, 6_200, 9_800, 66_800, 1_200),
            "tsk_g" => usage(3.84, 98_500, 22_140, 27_600, 342_000, 5_260),
            "tsk_h" => usage(4.60, 118_200, 29_400, 34_100, 428_500, 6_800),
            "tsk_i" => usage(0.0, 15_800, 3_600, 4_200, 39_900, 700),
            _ => None,
        };
        match task.id.as_str() {
            "tsk_pr_pending" => {
                publish(task, github(415, Some(TaskPullRequestState::Open), Some(TaskPullRequestChecks::Pending), now - 60_000));
            }
            "tsk_pr_pass" => {
                publish(task, github(416, Some(TaskPullRequestState::Open), Some(TaskPullRequestChecks::Passing), now - 180_000));
            }
            "tsk_pr_fix" => {
                publish(task, github(417, Some(TaskPullRequestState::Open), Some(TaskPullRequestChecks::Failing), now - 90_000));
            }
            "tsk_pr_attn" => {
                publish(task, TaskPull { draft: true, changes_requested: true, needs_attention: true, ..github(418, Some(TaskPullRequestState::Open), Some(TaskPullRequestChecks::Failing), now - 120_000) });
                task.comments = 3;
            }
            "tsk_pr_merged" => {
                publish(task, github(410, Some(TaskPullRequestState::Merged), Some(TaskPullRequestChecks::Passing), now - 900_000));
            }
            "tsk_pr_closed" => {
                publish(task, github(411, Some(TaskPullRequestState::Closed), Some(TaskPullRequestChecks::Failing), now - 720_000));
                task.comments = 1;
            }
            "tsk_k" => {
                let url = "https://gitlab.example.com/acme/api/-/merge_requests/18".to_owned();
                publish(task, TaskPull { url, host: TaskHost::GitLab, ..github(18, None, None, 0) });
            }
            _ => {}
        }
    }
    if let Some(task) = tasks.iter_mut().find(|t| t.id == "tsk_i") {
        task.run = Some(TaskRun::Direct);
    }
    if let Some(task) = tasks.iter_mut().find(|t| t.id == "tsk_e") {
        task.sizing = Some(TaskSizing { mode: TaskMode::Split, by_jev: true, detail: Some("split 84%".to_owned()) });
        task.subtasks = vec![
            subtask("S1", "Store icons in the app cache", SubtaskState::Succeeded, Some("3f9c2a1"), 1),
            subtask("S2", "Load cached icons before the network", SubtaskState::Reviewing, None, 1),
            subtask("S3", "Evict icons of removed projects", SubtaskState::Pending, None, 0),
        ];
    }
    let server: ServerKey = crate::servers::runtime::active(s).clone();
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.column = super::Column::start(&tasks);
    st.tasks = tasks;
    st.fetch = Fetch::Loaded { server };
    st.next_poll.set(f64::MAX);
}

/// The narrow board on a column without tasks.
pub(in crate::surfaces) fn setup_empty_column(s: &mut App) {
    setup_default(s);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.tasks.retain(|task| super::Column::of(task) != super::Column::Done);
    st.column = Some(super::Column::Done);
}

/// Long words everywhere a card puts them: title, project, branch, error, and the task it waits for.
/// In review: a failed task that already has a pull request, one publishing, and one with its action in flight.
pub(in crate::surfaces) fn setup_long(s: &mut App) {
    setup_default(s);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.column = Some(super::Column::Todo);
    let mut sending = st.tasks.iter().find(|task| task.id == "tsk_g").cloned();
    if let Some(task) = &mut sending {
        task.id = "tsk_j".to_owned();
        task.status = TaskStatus::Publishing;
    }
    st.tasks.extend(sending);
    st.busy = vec!["tsk_g".to_owned()];
    let title = "Migrate the organization billing settings page to the new form components, keeping the validation rules, the unsaved-changes prompt and the audit log entries it writes today";
    for task in &mut st.tasks {
        match task.id.as_str() {
            "tsk_a" => title.clone_into(&mut task.title),
            "tsk_b" => {
                task.depends_on = vec!["tsk_a".to_owned()];
                task.repositories[0].branch = Some("opencode/export-invoices-as-csv-with-localized-number-and-date-formats".to_owned());
                task.directory = "/workspace/harbor-internal-billing-and-reconciliation-platform".to_owned();
                task.project_id = "prj_unknown".to_owned();
                (task.comments, task.attachments) = (128, 14);
            }
            "tsk_f" => {
                title.clone_into(&mut task.title);
                publish(task, github(413, None, None, 0));
                task.error = Some(format!("The review stage failed: {title}, and tests still fail in packages/checkout/src/components/checkout.integration.test.ts"));
            }
            _ => {}
        }
    }
}

fn setup_fetch(s: &mut App, fetch: impl FnOnce(ServerKey) -> Fetch) {
    setup_default(s);
    let server = crate::servers::runtime::active(s).clone();
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.tasks.clear();
    st.column = None;
    st.fetch = fetch(server);
}

pub(in crate::surfaces) fn setup_empty(s: &mut App) {
    setup_fetch(s, |server| Fetch::Loaded { server });
}

pub(in crate::surfaces) fn setup_loading(s: &mut App) {
    setup_fetch(s, |server| Fetch::Pending { server });
}

pub(in crate::surfaces) fn setup_unsupported(s: &mut App) {
    setup_fetch(s, |server| Fetch::Unsupported { server });
}

pub(in crate::surfaces) fn setup_failed(s: &mut App) {
    setup_fetch(s, |server| Fetch::Failed { server, message: "connection refused".to_owned() });
}

fn subtask(id: &str, title: &str, state: SubtaskState, commit: Option<&str>, rounds: u64) -> TaskSubtask {
    let started = state != SubtaskState::Pending;
    TaskSubtask {
        id: id.to_owned(),
        title: title.to_owned(),
        state,
        session_id: started.then(|| format!("ses_{id}")),
        review_session_id: (rounds > 0).then(|| format!("ses_{id}_review")),
        rounds,
        commit: commit.map(str::to_owned),
    }
}

fn comment(id: &str, author: TaskAuthor, body: &str, ago_ms: i64, now: i64) -> TaskComment {
    TaskComment { id: id.to_owned(), author, author_name: None, session_id: None, body: body.to_owned(), created: now - ago_ms }
}

/// The task page of the failed task, on each tab.
fn setup_detail(s: &mut App, tab: super::Tab) {
    setup_default(s);
    let now = *s.now_ms;
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    if let Some(task) = st.tasks.iter_mut().find(|t| t.id == "tsk_f") {
        task.comments = 3;
        task.attachments = 2;
        task.description = Some(
            "## Goal\n\nRetry failed webhook deliveries with exponential backoff, so a receiver that is briefly down still gets every event.\n\n**Out of scope:** changing the payload format.\n\n## Expected behavior\n\n- Retry 5 times, waiting 1, 2, 4, 8 and 16 minutes.\n- Stop retrying on a `4xx` other than `429`.\n- Keep each attempt in `webhook_attempts` with its status.\n\n## Acceptance criteria\n\n- [ ] A `500` is retried until it succeeds or the attempts run out.\n- [ ] A `410` is not retried.\n- [ ] The dashboard shows the attempts.\n\n## Open decisions\n\n**Technical:** whether retries run in the existing queue or a new worker.\n\n**Product:** None."
                .to_owned(),
        );
    }
    st.detail = Some(super::Detail {
        id: "tsk_f".to_owned(),
        tab,
        comments: vec![
            comment("tcm_1", TaskAuthor::User, "Keep the attempts visible in the dashboard, support asked for it.", 7_200_000, now),
            comment("tcm_2", TaskAuthor::Jev, "Jev left the plan to you: the plan needs a person's decision (ready 81%, needs a person 34%).", 3_600_000, now),
            comment("tcm_3", TaskAuthor::Agent, "Review found that `deliver()` swallows timeouts; fixed in `webhooks/retry.ts`.", 600_000, now),
        ],
        attachments: vec![
            TaskAttachment { id: "tat_1".into(), blob_id: "blob_1".into(), name: "receiver-logs.txt".into(), mime: "text/plain".into(), size: 18_432, author: TaskAuthor::User, created: now },
            TaskAttachment { id: "tat_2".into(), blob_id: "blob_2".into(), name: "dashboard.png".into(), mime: "image/png".into(), size: 412_000, author: TaskAuthor::Agent, created: now },
        ],
        loaded: true,
        editing: false,
        uploading: 0,
    });
    st.next_detail.set(f64::MAX);
}

pub(in crate::surfaces) fn setup_detail_description(s: &mut App) {
    setup_detail(s, super::Tab::Description);
}

/// The Plan tab of the failed task, split by Jev, with a subtask its review rejected three times.
pub(in crate::surfaces) fn setup_detail_plan(s: &mut App) {
    setup_detail(s, super::Tab::Plan);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    if let Some(task) = st.tasks.iter_mut().find(|t| t.id == "tsk_f") {
        task.error = Some("The review rejected S2 3 times: a 429 is not retried".to_owned());
        task.stage = Some(TaskStage::Implement);
        task.stages = [S::Succeeded, S::Failed, S::Pending, S::Pending];
        task.sizing = Some(TaskSizing { mode: TaskMode::Split, by_jev: true, detail: Some("split 78%".to_owned()) });
        task.subtasks = vec![
            subtask("S1", "Record webhook delivery attempts", SubtaskState::Succeeded, Some("a41be07"), 1),
            subtask("S2", "Retry failed deliveries with backoff", SubtaskState::Failed, None, 3),
            subtask("S3", "Show the attempts in the dashboard", SubtaskState::Pending, None, 0),
        ];
        task.plan = Some(
            "## Summary\n\nRecord every delivery attempt, retry failures with exponential backoff in the existing queue, and show the attempts in the dashboard.\n\n## Decisions\n\n- **Queue or worker:** the existing `deliveries` queue, which already persists jobs.\n\n## S1 · Record webhook delivery attempts\n\n**Goal:** a `webhook_attempts` row per attempt.\n\n## S2 · Retry failed deliveries with backoff\n\n**Goal:** retry a `5xx` or `429` 5 times, waiting 1, 2, 4, 8 and 16 minutes.\n\n## S3 · Show the attempts in the dashboard\n\n**Goal:** the delivery page lists the attempts.".to_owned(),
        );
    }
}

pub(in crate::surfaces) fn setup_detail_comments(s: &mut App) {
    setup_detail(s, super::Tab::Comments);
}

pub(in crate::surfaces) fn setup_detail_attachments(s: &mut App) {
    setup_detail(s, super::Tab::Attachments);
}

pub(in crate::surfaces) fn setup_new(s: &mut App) {
    setup_default(s);
    let project = crate::surfaces::projects::default_choice(s).unwrap_or_default();
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.draft = Some(super::Draft { project, kind: None, describe: true, model: None, files: Vec::new() });
    st.title = rune::TextEdit::new("Retry webhook deliveries with backoff");
    st.description = rune::TextEdit::new("Receivers that are down for a minute lose events. Retry with **backoff** and show the attempts in the dashboard.\n\n- [ ] Retry 5 times\n- [ ] Show attempts\n\n[receiver-logs.txt](attachments/blob_1/receiver-logs.txt)");
}

pub(in crate::surfaces) fn setup_new_preview(s: &mut App) {
    setup_new(s);
    s.kernel.slots.get_mut(&BOARD_STATE).editors[0].preview = true;
}

pub(in crate::surfaces) fn setup_detail_edit(s: &mut App) {
    setup_detail(s, super::Tab::Description);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    let body = st.tasks.iter().find(|t| t.id == "tsk_f").and_then(|t| t.description.clone()).unwrap_or_default();
    st.edit_title = rune::TextEdit::new("Retry webhook deliveries with backoff");
    st.edit_body = rune::TextEdit::new(&body);
    st.editors[1].uploading = 1;
    if let Some(detail) = st.detail.as_mut() {
        detail.editing = true;
    }
}

pub(in crate::surfaces) fn setup_settings(s: &mut App) {
    setup_default(s);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.settings.value = Some(opencode_kit::model::BoardSettings {
        orchestrator_model: None,
        stage_models: [None, None, None, None],
        describe_model: None,
        wiki_model: None,
        autonomy: opencode_kit::model::BoardAutonomy::Balanced,
        auto_approve_plan: true,
        auto_publish: false,
        jev_key: false,
    });
    st.settings.wiki = Some(opencode_kit::model::WikiSettings { auto_curate: false });
    st.settings.git_hosts.load = super::git_hosts::Load::Loaded(Vec::new());
    crate::session::meta::flags::set_fixture(s, None, "wiki_proactive", true);
    s.open_settings_at(opencode_feature_settings::pages::Page::Plugin(super::source::SETTINGS_PAGE.to_owned()));
}

fn model(provider: &str, id: &str, variant: &str) -> opencode_kit::model::ModelRef {
    opencode_kit::model::ModelRef { provider: provider.to_owned(), id: id.to_owned(), variant: variant.to_owned() }
}

/// Settings › Board scoped to one project: its review model overridden, every other role
/// inheriting the global settings; Jev curates wiki proposals.
pub(in crate::surfaces) fn setup_settings_project(s: &mut App) {
    setup_settings(s);
    let catalog: Vec<(String, String)> =
        s.composer_ext.pickers.catalog.models.iter().map(|m| (m.provider().to_owned(), m.id().to_owned())).collect();
    let pick = |i: usize, provider: &str, id: &str| catalog.get(i).map_or_else(|| model(provider, id, ""), |(p, m)| model(p, m, ""));
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    if let Some(value) = st.settings.value.as_mut() {
        value.stage_models[0] = Some(pick(0, "anthropic", "claude-opus-4-5"));
        value.stage_models[1] = Some(pick(1, "openai", "gpt-5"));
        value.orchestrator_model = Some(pick(3, "anthropic", "claude-haiku-4-5"));
        value.jev_key = true;
    }
    let mut review = pick(2, "anthropic", "claude-sonnet-4-5");
    review.variant = "high".to_owned();
    st.settings.scope = Some("rpj_lumen".to_owned());
    st.settings.wiki = Some(opencode_kit::model::WikiSettings { auto_curate: true });
    crate::surfaces::projects::story::register(s);
    let projects = &mut s.kernel.slots.get_mut(&crate::surfaces::projects::PROJECTS_STATE).projects;
    projects[0].models.stages[2] = Some(review);
}

/// Settings › Board › Autopilot with a Jev key saved.
pub(in crate::surfaces) fn setup_settings_autopilot(s: &mut App) {
    setup_settings_project(s);
    s.kernel.slots.get_mut(&BOARD_STATE).settings.tab = super::SettingsTab::Autopilot;
}

/// The task page with everything long: title, branch, error, dependencies, a table, code and
/// subtask titles. Nothing may be wider than a phone.
pub(in crate::surfaces) fn setup_detail_long(s: &mut App) {
    setup_detail_plan(s);
    let choice = s.composer_ext.pickers.catalog.models.first().map(|m| model(m.provider(), m.id(), "high"));
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    let Some(task) = st.tasks.iter_mut().find(|t| t.id == "tsk_f") else { return };
    task.title = "Retry webhook deliveries with exponential backoff and show every attempt, with its status and response time, in the dashboard".to_owned();
    task.repositories[0].branch = Some("opencode/retry-webhook-deliveries-with-exponential-backoff-and-dashboard".to_owned());
    task.error = Some("The review stage failed: packages/webhooks/test/integration/deliveries/retry-with-exponential-backoff.test.ts still fails after 3 rounds".to_owned());
    task.model = choice;
    task.depends_on = vec!["tsk_d".to_owned(), "tsk_h".to_owned()];
    task.comments = 128;
    task.subtasks[0].title = "Record webhook delivery attempts with their status, response time and the receiver's address".to_owned();
    task.description = Some("## Attempts\n\n| Attempt | Waits | Receiver status | What the dashboard shows |\n| --- | --- | --- | --- |\n| 1 | 1 minute | `500` | The response body and its time |\n| 5 | 16 minutes | `503` | Gave up, with the reason |\n\n```ts\nexport async function deliver(event: WebhookEvent, options: DeliveryOptions = { attempts: 5, base: 60_000 }) {\n  return retry(() => post(event), options)\n}\n```\n\nSee https://example.com/docs/webhooks/deliveries/retries-with-exponential-backoff-and-jitter for the receiver's side.".to_owned());
    task.plan.clone_from(&task.description);
}

/// The page of a task not started yet: its foot starts it, in either run mode.
pub(in crate::surfaces) fn setup_detail_start(s: &mut App) {
    setup_detail(s, super::Tab::Description);
    open_other(s, "tsk_a");
}

/// Tasks of a project with several repositories: one before its plan, one at work in two of three,
/// and one with a pull request in each repository it changed.
pub(in crate::surfaces) fn setup_repositories(s: &mut App) {
    setup_default(s);
    crate::surfaces::projects::story::register(s);
    let now = *s.now_ms;
    let of = |name: &str, selected| repository(&format!("/workspace/{name}"), selected);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    for task in &mut st.tasks {
        task.repositories = match task.id.as_str() {
            "tsk_a" => vec![of("lumen-api", None), of("lumen-web", None), of("lumen-infra", None)],
            "tsk_e" => vec![
                TaskRepository { branch: Some("opencode/cache-project-icons".to_owned()), ..of("lumen-api", Some(true)) },
                TaskRepository { branch: Some("opencode/cache-project-icons".to_owned()), ..of("lumen-web", Some(true)) },
                of("lumen-infra", Some(false)),
            ],
            "tsk_pr_attn" => {
                let open = Some(TaskPullRequestState::Open);
                let failing = TaskPull { needs_attention: true, ..github(418, open, Some(TaskPullRequestChecks::Failing), now - 120_000) };
                let branch = || Some("opencode/preserve-filter-state".to_owned());
                vec![
                    TaskRepository { branch: branch(), pull: Some(failing), ..of("lumen-api", Some(true)) },
                    TaskRepository {
                        branch: branch(),
                        pull: Some(github(96, open, Some(TaskPullRequestChecks::Passing), now - 120_000)),
                        ..of("lumen-web", Some(true))
                    },
                    of("lumen-infra", Some(false)),
                ]
            }
            _ => continue,
        };
        task.project = Some("rpj_lumen".to_owned());
    }
}

/// The page of a task that published a pull request in two of its project's three repositories.
pub(in crate::surfaces) fn setup_detail_repositories(s: &mut App) {
    setup_repositories(s);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.detail = Some(super::Detail { id: "tsk_pr_attn".to_owned(), loaded: true, ..super::Detail::default() });
    st.next_detail.set(f64::MAX);
}

/// The new-task dialog on a project with several repositories.
pub(in crate::surfaces) fn setup_new_repositories(s: &mut App) {
    crate::surfaces::projects::story::register(s);
    setup_new(s);
}

/// The page of a published task: no action left, its pull request in the overflow menu.
pub(in crate::surfaces) fn setup_detail_done(s: &mut App) {
    setup_detail(s, super::Tab::Comments);
    open_other(s, "tsk_h");
}

/// The page of a watched open draft PR that used up its 3 automatic fix rounds and needs attention.
pub(in crate::surfaces) fn setup_detail_pr(s: &mut App) {
    setup_default(s);
    let now = *s.now_ms;
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    if let Some(task) = st.tasks.iter_mut().find(|t| t.id == "tsk_pr_attn") {
        task.description = Some(
            "## Goal\n\nKeep the active sidebar filter across project switches and window reloads so users do not lose their filtered list.\n\n## Acceptance criteria\n\n- [x] Persist the filter string per workspace.\n- [ ] Restore focus without re-fetching sessions."
                .to_owned(),
        );
    }
    st.detail = Some(super::Detail {
        id: "tsk_pr_attn".to_owned(),
        tab: super::Tab::Comments,
        comments: vec![
            comment("tcm_pr_1", TaskAuthor::Agent, "PR fix round 1/3: fixed `sidebar-filter.test.ts` snapshot mismatch and pushed `e82a10c`.", 1_800_000, now),
            comment("tcm_pr_2", TaskAuthor::Agent, "PR fix round 2/3: addressed review comment on `restoreFilter()` debouncing and pushed `4c91f2a`.", 900_000, now),
            comment("tcm_pr_3", TaskAuthor::Agent, "PR fix round 3/3: `ci / desktop-e2e` still fails and changes are still requested after 3 fix rounds. Handing back to you.", 120_000, now),
        ],
        attachments: Vec::new(),
        loaded: true,
        editing: false,
        uploading: 0,
    });
    st.next_detail.set(f64::MAX);
}

/// The page of a watched PR that was closed without merging.
pub(in crate::surfaces) fn setup_detail_pr_closed(s: &mut App) {
    setup_default(s);
    let now = *s.now_ms;
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    if let Some(task) = st.tasks.iter_mut().find(|t| t.id == "tsk_pr_closed") {
        task.description = Some(
            "## Goal\n\nStream audit log exports as newline-delimited JSON so large workspaces export without buffering the whole payload in memory."
                .to_owned(),
        );
    }
    st.detail = Some(super::Detail {
        id: "tsk_pr_closed".to_owned(),
        tab: super::Tab::Description,
        comments: vec![comment(
            "tcm_pr_closed_1",
            TaskAuthor::Agent,
            "Pull request #411 was closed without merging; stopped watching it.",
            720_000,
            now,
        )],
        attachments: Vec::new(),
        loaded: true,
        editing: false,
        uploading: 0,
    });
    st.next_detail.set(f64::MAX);
}

/// The page of a subscription task (zero USD spend, non-zero tokens) awaiting plan approval.
pub(in crate::surfaces) fn setup_detail_tokens(s: &mut App) {
    setup_detail(s, super::Tab::Plan);
    if let Some(task) = s.kernel.slots.get_mut(&BOARD_STATE).tasks.iter_mut().find(|t| t.id == "tsk_d") {
        task.plan = Some(
            "## Summary\n\nReplace the legacy settings forms with the shared field components while preserving keyboard navigation and unsaved-change warnings.\n\n## Steps\n\n- Migrate billing, members, and security sections.\n- Keep existing validation messages and audit log entries intact."
                .to_owned(),
        );
    }
    open_other(s, "tsk_d");
}

/// The page of a published GitLab task: shows `!18` and "Open merge request".
pub(in crate::surfaces) fn setup_detail_gitlab(s: &mut App) {
    setup_detail(s, super::Tab::Description);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    if let Some(task) = st.tasks.iter_mut().find(|t| t.id == "tsk_k") {
        task.description = Some(
            "## Goal\n\nExpose per-stage pipeline durations and failure counts on `/metrics` so Prometheus can scrape the runner.\n\n## Acceptance criteria\n\n- [x] Histogram `pipeline_stage_duration_seconds` labelled by stage.\n- [x] Counter `pipeline_stage_failures_total` incremented on failure.\n- [x] Merge request `!18` opened on `gitlab.example.com`."
                .to_owned(),
        );
    }
    open_other(s, "tsk_k");
}

fn git_host_conn(id: &str, provider: TaskHost, name: &str, url: &str, username: &str) -> GitHostConnection {
    GitHostConnection { id: id.to_owned(), provider, name: name.to_owned(), url: url.to_owned(), username: username.to_owned() }
}

fn setup_settings_git_hosts(s: &mut App, connections: Vec<GitHostConnection>, editor: super::git_hosts::Editor) {
    setup_settings(s);
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.settings.git_hosts.load = super::git_hosts::Load::Loaded(connections);
    st.settings.git_hosts.editor = editor;
    st.settings.tab = super::SettingsTab::GitHosts;
}

/// Settings › Board › Connections with no saved connections.
pub(in crate::surfaces) fn setup_settings_git_hosts_empty(s: &mut App) {
    setup_settings_git_hosts(s, Vec::new(), super::git_hosts::Editor::Closed);
}

/// Settings › Board › Connections with one saved connection.
pub(in crate::surfaces) fn setup_settings_git_hosts_one(s: &mut App) {
    setup_settings_git_hosts(
        s,
        vec![git_host_conn("ghc_1", TaskHost::GitHub, "GitHub", "https://github.com", "alice")],
        super::git_hosts::Editor::Closed,
    );
}

/// Settings › Board › Connections with multiple saved GitHub and GitLab connections.
pub(in crate::surfaces) fn setup_settings_git_hosts_many(s: &mut App) {
    setup_settings_git_hosts(
        s,
        vec![
            git_host_conn("ghc_1", TaskHost::GitHub, "GitHub", "https://github.com", "octocat"),
            git_host_conn("ghc_2", TaskHost::GitLab, "Work Self-Hosted", "https://git.corp.example:8443/gitlab", "a.silva"),
            git_host_conn("ghc_3", TaskHost::GitHub, "Enterprise GitHub", "https://github.corp.example", "release-bot"),
        ],
        super::git_hosts::Editor::Closed,
    );
}

/// Settings › Board › Connections with the Add form testing a token over http://.
pub(in crate::surfaces) fn setup_settings_git_hosts_testing(s: &mut App) {
    setup_settings_git_hosts(
        s,
        vec![git_host_conn("ghc_1", TaskHost::GitHub, "GitHub", "https://github.com", "alice")],
        super::git_hosts::Editor::Adding(Box::new(super::git_hosts::AddDraft {
            provider: TaskHost::GitLab,
            name: rune::TextEdit::new("Local GitLab"),
            url: rune::TextEdit::new("http://gitlab.local:8080"),
            email: rune::TextEdit::default(),
            token: rune::TextEdit::new("glpat-example-redacted"),
            submit: super::git_hosts::Submit::Testing,
        })),
    );
}

/// Settings › Board › Connections with the Add form showing the unencrypted http:// warning while editing.
pub(in crate::surfaces) fn setup_settings_git_hosts_http(s: &mut App) {
    setup_settings_git_hosts(
        s,
        Vec::new(),
        super::git_hosts::Editor::Adding(Box::new(super::git_hosts::AddDraft {
            provider: TaskHost::GitLab,
            name: rune::TextEdit::new("Internal Mirror"),
            url: rune::TextEdit::new("http://gitlab.internal.example:8080"),
            email: rune::TextEdit::default(),
            token: rune::TextEdit::new("glpat-example-redacted"),
            submit: super::git_hosts::Submit::Editing,
        })),
    );
}

/// Settings › Board › Connections with the Add form showing a refused token error inline.
pub(in crate::surfaces) fn setup_settings_git_hosts_refused(s: &mut App) {
    setup_settings_git_hosts(
        s,
        vec![git_host_conn("ghc_1", TaskHost::GitLab, "Client Alpha", "https://gitlab.alpha.example", "alice")],
        super::git_hosts::Editor::Adding(Box::new(super::git_hosts::AddDraft {
            provider: TaskHost::GitHub,
            name: rune::TextEdit::new("GitHub"),
            url: rune::TextEdit::new("https://github.com"),
            email: rune::TextEdit::default(),
            token: rune::TextEdit::new("ghp_invalid_example"),
            submit: super::git_hosts::Submit::Error(
                "GitHub refused the token. Check that it is valid and has the required permissions.".to_owned(),
            ),
        })),
    );
}

/// Settings › Board › Connections with the Add form showing an unreachable host / VPN error inline.
pub(in crate::surfaces) fn setup_settings_git_hosts_unreachable(s: &mut App) {
    setup_settings_git_hosts(
        s,
        Vec::new(),
        super::git_hosts::Editor::Adding(Box::new(super::git_hosts::AddDraft {
            provider: TaskHost::GitLab,
            name: rune::TextEdit::new("Corporate GitLab"),
            url: rune::TextEdit::new("https://git.corp.example"),
            email: rune::TextEdit::default(),
            token: rune::TextEdit::new("glpat-example-redacted"),
            submit: super::git_hosts::Submit::Error(
                "Could not reach https://git.corp.example. Check the address, VPN connection, or network settings.".to_owned(),
            ),
        })),
    );
}

/// Settings › Board › Connections with a saved Jira, and the Add form of another.
pub(in crate::surfaces) fn setup_settings_jira(s: &mut App) {
    crate::session::meta::flags::set_fixture(s, None, super::import::FLAG, true);
    setup_settings_git_hosts(
        s,
        vec![
            git_host_conn("ghc_1", TaskHost::GitHub, "GitHub", "https://github.com", "octocat"),
            git_host_conn("ghc_2", TaskHost::Jira, "Acme Jira", "https://acme.atlassian.net", "Mona Lisa"),
        ],
        super::git_hosts::Editor::Adding(Box::new(super::git_hosts::AddDraft {
            provider: TaskHost::Jira,
            url: rune::TextEdit::default(),
            ..super::git_hosts::AddDraft::default()
        })),
    );
}

fn open_other(s: &mut App, id: &str) {
    if let Some(detail) = s.kernel.slots.get_mut(&BOARD_STATE).detail.as_mut() {
        detail.id = id.to_owned();
    }
}
