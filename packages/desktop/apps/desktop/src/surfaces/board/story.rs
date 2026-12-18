//! Board scenes: one task in every state, so the columns and the stage trail can be checked
//! with `--scene board --snap`.

use opencode_kit::model::{TaskInfo, TaskStage, TaskStageState as S, TaskStatus};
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
        status,
        stage,
        stages,
        position: 0,
        session_id: (status != TaskStatus::Todo).then(|| format!("ses_{id}")),
        worktree: None,
        branch: (status != TaskStatus::Todo).then(|| format!("opencode/{id}")),
        base: Some("dev".to_owned()),
        pull_request: (status == TaskStatus::Done).then(|| "https://github.com/acme/lumen/pull/412".to_owned()),
        pull_number: (status == TaskStatus::Done).then_some(412),
        error: (status == TaskStatus::Failed).then(|| "The review stage failed: tests still fail in checkout.test.ts".to_owned()),
        updated: 0,
    }
}

pub(in crate::surfaces) fn setup_default(s: &mut App) {
    crate::scenes::open_scene(s);
    s.finish_stream();
    crate::scenes::side_tabs(s);
    *s.route = Route::Board;
    let projects: Vec<(String, String)> = s.projects.iter().map(|p| (p.id.clone(), p.directory.clone())).collect();
    let pick = |i: usize| projects.get(i % projects.len().max(1)).map_or(("prj", "/workspace/lumen"), |(id, dir)| (id.as_str(), dir.as_str()));
    use TaskStatus as T;
    let tasks = vec![
        task("tsk_a", "Add rate limiting to the public API", pick(0), T::Todo, None, [S::Pending; 4]),
        task("tsk_b", "Export invoices as CSV", pick(1), T::Queued, None, [S::Pending; 4]),
        task("tsk_c", "Fix flaky checkout test on CI", pick(0), T::Running, Some(TaskStage::Plan), [S::Running, S::Pending, S::Pending, S::Pending]),
        task("tsk_d", "Migrate settings page to the new form components", pick(1), T::AwaitingPlan, Some(TaskStage::Implement), [S::Succeeded, S::Pending, S::Pending, S::Pending]),
        task("tsk_e", "Cache project icons between launches", pick(0), T::Running, Some(TaskStage::Implement), [S::Succeeded, S::Running, S::Pending, S::Pending]),
        task("tsk_f", "Retry webhook deliveries with backoff", pick(1), T::Failed, Some(TaskStage::Review), [S::Succeeded, S::Succeeded, S::Failed, S::Pending]),
        task("tsk_g", "Show branch name in the session header", pick(0), T::AwaitingPublish, None, [S::Succeeded; 4]),
        task("tsk_h", "Remove the legacy onboarding flow", pick(1), T::Done, None, [S::Succeeded; 4]),
    ];
    let server: ServerKey = crate::servers::runtime::active(s).clone();
    let st = s.kernel.slots.get_mut(&BOARD_STATE);
    st.tasks = tasks;
    st.fetch = Fetch::Loaded { server };
    st.next_poll.set(f64::MAX);
}
