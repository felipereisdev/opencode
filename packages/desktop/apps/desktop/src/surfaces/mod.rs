pub mod automations;
pub mod board;
pub mod browser;
pub mod code_view;
pub mod egg;
pub mod files;
pub mod glitch;
pub mod mcp_apps;
#[cfg(feature = "office")]
pub mod office;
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
    use super::board::{story, view};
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
        ("board-new", story::setup_new),
        ("board-new-preview", story::setup_new_preview),
        ("board-detail-edit", story::setup_detail_edit),
        ("board-detail", story::setup_detail_description),
        ("board-detail-plan", story::setup_detail_plan),
        ("board-detail-comments", story::setup_detail_comments),
        ("board-detail-attachments", story::setup_detail_attachments),
        ("board-settings", story::setup_settings),
        ("board-settings-project", story::setup_settings_project),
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
