pub mod automations;
pub mod board;
pub mod browser;
pub mod code_view;
pub mod compact;
pub mod egg;
pub mod files;
pub mod glitch;
pub mod mcp_apps;
#[cfg(feature = "office")]
pub mod office;
pub mod projects;
pub mod review;
pub(crate) mod split;
pub mod terminal;
pub mod updater;
pub mod wiki;

// The registration macro emits a linker section. Keep it outside Automations,
// which forbids unsafe attributes even in macro expansions.
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod automation_scenes {
    use super::automations::{story, view};
    use crate::stories::{Story, stage};

    rune_register::register!(crate::stories::STORY_LIST: Story = [
        Story {
            path: "Shell/Automations",
            scene: |s| {
                story::setup_default(s);
                stage(s, |s, p| view::page(s, p, [980.0, 640.0]));
            },
            knobs: &[],
            keys: story::KEYS,
            variants: story::VARIANTS,
        },
    ]);
    rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
        ("automations", story::setup_default),
        ("automations-workbench", story::setup_workbench),
        ("automations-empty", story::setup_empty),
        ("automations-long-prompt", story::setup_long),
        ("automations-long-prompt-open", story::setup_long_open),
        ("automations-failed", story::setup_failed),
        ("automations-edit", story::setup_edit),
        ("session-automations", story::setup_session),
    ]);
}

#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod board_scenes {
    use super::board::{import::story as import_story, story, view};
    use crate::stories::{Story, stage};

    rune_register::register!(crate::stories::STORY_LIST: Story = [
        Story {
            path: "Shell/Board",
            scene: |s| {
                story::setup_default(s);
                stage(s, |s, p| view::page(s, p, [1200.0, 760.0]));
            },
            knobs: &[],
            keys: &[],
            variants: &[],
        },
    ]);
    rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
        ("board", story::setup_default),
        ("board-column-empty", story::setup_empty_column),
        ("board-long", story::setup_long),
        ("board-empty", story::setup_empty),
        ("board-loading", story::setup_loading),
        ("board-unsupported", story::setup_unsupported),
        ("board-failed", story::setup_failed),
        ("board-new", story::setup_new),
        ("board-new-preview", story::setup_new_preview),
        ("board-detail-edit", story::setup_detail_edit),
        ("board-detail", story::setup_detail_description),
        ("board-detail-plan", story::setup_detail_plan),
        ("board-detail-comments", story::setup_detail_comments),
        ("board-detail-attachments", story::setup_detail_attachments),
        ("board-settings", story::setup_settings),
        ("board-settings-project", story::setup_settings_project),
        ("board-settings-autopilot", story::setup_settings_autopilot),
        ("board-settings-git-hosts-empty", story::setup_settings_git_hosts_empty),
        ("board-settings-git-hosts-one", story::setup_settings_git_hosts_one),
        ("board-settings-git-hosts-many", story::setup_settings_git_hosts_many),
        ("board-settings-git-hosts-testing", story::setup_settings_git_hosts_testing),
        ("board-settings-git-hosts-http", story::setup_settings_git_hosts_http),
        ("board-settings-git-hosts-refused", story::setup_settings_git_hosts_refused),
        ("board-settings-git-hosts-unreachable", story::setup_settings_git_hosts_unreachable),
        ("board-settings-jira", story::setup_settings_jira),
        ("board-detail-long", story::setup_detail_long),
        ("board-detail-start", story::setup_detail_start),
        ("board-detail-done", story::setup_detail_done),
        ("board-detail-pr", story::setup_detail_pr),
        ("board-detail-pr-closed", story::setup_detail_pr_closed),
        ("board-detail-tokens", story::setup_detail_tokens),
        ("board-detail-gitlab", story::setup_detail_gitlab),
        ("board-import", import_story::setup_offered),
        ("board-import-list", import_story::setup_list),
        ("board-import-loading", import_story::setup_loading),
        ("board-import-empty", import_story::setup_empty),
        ("board-import-no-repository", import_story::setup_no_repository),
        ("board-import-failed", import_story::setup_failed),
        ("board-import-running", import_story::setup_importing),
        ("board-import-partial", import_story::setup_partial),
        ("board-detail-issue", import_story::setup_detail),
        ("board-import-repositories", import_story::setup_repositories),
        ("board-import-jira", import_story::setup_jira),
        ("board-repositories", story::setup_repositories),
        ("board-detail-repositories", story::setup_detail_repositories),
        ("board-new-repositories", story::setup_new_repositories),
    ]);
}

#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod projects_scenes {
    use super::projects::{story, view};
    use crate::stories::{Story, stage};

    rune_register::register!(crate::stories::STORY_LIST: Story = [
        Story {
            path: "Shell/Projects",
            scene: |s| {
                story::setup_default(s);
                stage(s, view::page);
            },
            knobs: &[],
            keys: &[],
            variants: &[],
        },
    ]);
    rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
        ("projects", story::setup_default),
        ("projects-empty", story::setup_empty),
        ("projects-loading", story::setup_loading),
        ("projects-failed", story::setup_failed),
        ("projects-delete", story::setup_delete),
        ("projects-new", story::setup_new),
        ("projects-new-filled", story::setup_new_filled),
        ("projects-edit", story::setup_edit),
        ("projects-tracker", story::setup_tracker),
        ("projects-refused", story::setup_refused),
    ]);
}

#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod wiki_scenes {
    use super::wiki::{story, view};
    use crate::stories::{Story, stage};

    rune_register::register!(crate::stories::STORY_LIST: Story = [
        Story {
            path: "Shell/Wiki",
            scene: |s| {
                story::setup_default(s);
                stage(s, |s, p| view::page(s, p, [1200.0, 760.0]));
            },
            knobs: &[],
            keys: &[],
            variants: &[],
        },
    ]);
    rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
        ("wiki", story::setup_default),
        ("wiki-page", story::setup_page),
        ("wiki-edit", story::setup_edit),
        ("wiki-new", story::setup_new),
        ("wiki-delete", story::setup_delete),
        ("wiki-missing", story::setup_missing),
        ("wiki-long", story::setup_long),
        ("wiki-search", story::setup_search),
        ("wiki-proposals", story::setup_proposals),
        ("wiki-decided", story::setup_decided),
        ("wiki-empty", story::setup_empty),
        ("wiki-history", story::setup_history),
        ("wiki-deleted", story::setup_deleted),
        ("wiki-scan-empty", story::setup_scan_empty),
        ("wiki-scan-running", story::setup_scan_running),
        ("wiki-scan-done", story::setup_scan_done),
        ("wiki-scan-failed", story::setup_scan_failed),
    ]);
}
