//! Settings › Board: the models the board's agents use (for every project, or one project's
//! overrides), Jev's autopilot for approvals and wiki proposals, and the git hosts tasks publish to,
//! a tab each. Served as a settings plugin page (`source::SETTINGS_PAGE`) so it lives with the board.

use opencode_feature_settings::{list, setting, switch};
use opencode_i18n::t;
use opencode_kit::client::model_json;
use opencode_kit::model::{BoardAutonomy, BoardSettings, ModelRef, ProjectSettings, TASK_STAGES, TaskStage};
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::button;
use rune::{Align, Color, Cursor, El, TextStyle, Tx, col, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Loader, SegmentedControl, Switch, TextInput};
use rune_theme_opencode::icons as ic;
use serde_json::{Value, json};

use crate::App;
use crate::surfaces::compact;

use super::{BOARD_STATE, ProjectScope, SettingsTab, source};

const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

fn autonomy_label(level: BoardAutonomy) -> &'static str {
    match level {
        BoardAutonomy::Off => t!("board.settings.autonomy.off"),
        BoardAutonomy::Cautious => t!("board.settings.autonomy.cautious"),
        BoardAutonomy::Balanced => t!("board.settings.autonomy.balanced"),
        BoardAutonomy::High => t!("board.settings.autonomy.high"),
    }
}

/// A menu's button in a row: a finger's height on a phone.
fn menu_h(s: &App) -> f32 {
    if compact::on(s) { compact::TOUCH } else { 28.0 }
}

/// A row's switch: on a phone its padding reaches [`compact::TOUCH`], and its margin gives the
/// room back so the row keeps its rhythm.
fn touch(s: &App, switch: El) -> El {
    if !compact::on(s) {
        return switch;
    }
    switch.px(12.0).py(14.0).mx(-8.0).my(-10.0)
}

fn save(s: &mut App, changes: Value, tx: &mut Tx) {
    source::save_settings(s, changes, tx);
}

fn model_change(key: String) -> impl Fn(&mut App, Option<ModelRef>, &mut Tx) + Clone + 'static {
    move |s, model, tx| save(s, json!({ key.as_str(): model.as_ref().map(model_json).unwrap_or(Value::Null) }), tx)
}

fn stage_hint(stage: TaskStage) -> &'static str {
    match stage {
        TaskStage::Plan => t!("board.settings.planHint"),
        TaskStage::Implement => t!("board.settings.implementHint"),
        TaskStage::Review => t!("board.settings.reviewHint"),
        TaskStage::Qa => t!("board.settings.qaHint"),
    }
}

/// Title, description, body and no header actions, as a plugin page gives them.
pub fn page(s: &App, p: &Pal) -> (String, String, El, Option<El>) {
    let title = t!("board.settings.title").to_owned();
    let description = t!("board.settings.description").to_owned();
    let settings = &s.kernel.slots.get(&BOARD_STATE).settings;
    let panel = match (settings.tab, &settings.value) {
        (SettingsTab::Projects, _) => super::projects::panel(s, p),
        (SettingsTab::GitHosts, _) => super::git_hosts::panel(s, p),
        (SettingsTab::Models, Some(value)) => models(s, p, value),
        (SettingsTab::Autopilot, Some(value)) => autopilot(s, p, value),
        (_, None) => row()
            .key("board-settings-loading")
            .gap(8.0)
            .center_y()
            .child(Loader::new().build(&kit(p)))
            .child(text(t!("board.settings.loading")).font(CTRL).color(p.muted)),
    };
    let body = col().key("board-settings").w_full().gap(16.0).child(tabs(s, p, settings.tab)).child(panel);
    (title, description, body, None)
}

fn tabs(s: &App, p: &Pal, picked: SettingsTab) -> El {
    let key = "board-settings-tabs";
    let label = t!("board.settings.title");
    let items = SettingsTab::ALL.map(|tab| match tab {
        SettingsTab::Models => ("board-settings-tab-models", t!("board.settings.models")),
        SettingsTab::Autopilot => ("board-settings-tab-autopilot", t!("board.settings.autopilot")),
        SettingsTab::Projects => ("board-settings-tab-projects", t!("board.settings.projects")),
        SettingsTab::GitHosts => ("board-settings-tab-git-hosts", t!("board.settings.gitHosts")),
    });
    let at = SettingsTab::ALL.iter().position(|tab| *tab == picked);
    let pick = |s: &mut App, i: usize, tx: &mut Tx| open_tab(s, SettingsTab::ALL[i], tx);
    if compact::on(s) {
        let items = items.map(|(key, label)| compact::Tab { key: key.to_owned(), label, count: None });
        return compact::tabs(p, key, label, &items, at, pick);
    }
    let labels = items.map(|(_, label)| label);
    let control = items
        .iter()
        .enumerate()
        .fold(SegmentedControl::new(&labels, at), |control, (i, (key, _))| control.segment_key(i, *key))
        .label(label)
        .fit()
        .on_pick(pick)
        .build(&kit(p))
        .key(key)
        .cursor(Cursor::Pointer);
    row().w_full().child(control)
}

pub(super) fn open_tab(s: &mut App, tab: SettingsTab, tx: &mut Tx) {
    s.kernel.slots.get_mut(&BOARD_STATE).settings.tab = tab;
    tx.instant();
}

fn models(s: &App, p: &Pal, value: &BoardSettings) -> El {
    let scope = s.kernel.slots.get(&BOARD_STATE).settings.scope.as_ref();
    let picker_row = setting(p, "board-settings-scope", t!("board.settings.scope"), t!("board.settings.scopeHint"), scope_menu(s, p, scope));
    let body = match scope {
        None => list(p, "board-settings-models", global_rows(s, p, value)),
        Some(ProjectScope { id, value: Some(project), .. }) => list(p, "board-settings-models", project_rows(s, p, value, id, project)),
        Some(ProjectScope { failed: true, .. }) => {
            col().key("board-settings-project-failed").w_full().child(text(t!("board.settings.projectFailed")).font(CTRL).color(p.muted).wrap())
        }
        Some(_) => row()
            .key("board-settings-project-loading")
            .gap(8.0)
            .center_y()
            .child(Loader::new().build(&kit(p)))
            .child(text(t!("board.settings.projectLoading")).font(CTRL).color(p.muted)),
    };
    col().key("board-settings-models-panel").w_full().gap(12.0).child(list(p, "board-settings-scope-list", vec![picker_row])).child(body)
}

fn global_rows(s: &App, p: &Pal, value: &BoardSettings) -> Vec<El> {
    let key = "board-settings-orchestrator-model";
    let orchestrator =
        super::models::picker(s, p, key, value.orchestrator_model.as_ref(), t!("board.model.orchestrator"), model_change("orchestratorModel".to_owned())).h(menu_h(s));
    let mut rows = vec![setting(p, key, t!("board.settings.orchestrator"), t!("board.settings.orchestratorHint"), orchestrator)];
    rows.extend(TASK_STAGES.iter().enumerate().map(|(i, stage)| {
            let none = if i == 0 { t!("board.model.server") } else { t!("board.model.previous") };
            let key = format!("board-settings-{}-model", stage.key());
            let picker = super::models::picker(s, p, &key, value.stage_models[i].as_ref(), none, model_change(format!("{}Model", stage.key()))).h(menu_h(s));
            setting(p, &key, super::card::stage_label(*stage), stage_hint(*stage), picker)
    }));
    let describe = super::models::picker(
        s,
        p,
        "board-settings-describe-model",
        value.describe_model.as_ref(),
        t!("board.model.plan"),
        model_change("describeModel".to_owned()),
    )
    .h(menu_h(s));
    rows.push(setting(p, "board-settings-describe-model", t!("board.settings.describeModel"), t!("board.settings.describeModelHint"), describe));
    if super::super::wiki::proactive(s) {
        let key = "board-settings-wiki-model";
        let wiki = super::models::picker(s, p, key, value.wiki_model.as_ref(), t!("board.model.plan"), model_change("wikiModel".to_owned())).h(menu_h(s));
        rows.push(setting(p, key, t!("board.settings.wikiModel"), t!("board.settings.wikiModelHint"), wiki));
    }
    rows
}

/// What a role inherits when the project has no override: the global model, else the global
/// setting's own fallback.
fn inherited(s: &App, global: Option<&ModelRef>, fallback: &str) -> String {
    let source = global.map_or_else(|| fallback.to_owned(), |m| super::models::label(s, m));
    t!("board.settings.inherits", model = source).to_owned()
}

fn project_rows(s: &App, p: &Pal, global: &BoardSettings, id: &str, project: &ProjectSettings) -> Vec<El> {
    let none = inherited(s, global.orchestrator_model.as_ref(), t!("board.model.plan"));
    let key = "board-settings-project-orchestrator-model";
    let control = override_control(s, p, key, project.orchestrator_model.as_ref(), &none, id, "orchestratorModel".to_owned());
    let mut rows = vec![setting(p, key, t!("board.settings.orchestrator"), t!("board.settings.projectHint"), control)];
    rows.extend(TASK_STAGES.iter().enumerate().map(|(i, stage)| {
            let fallback = if i == 0 { t!("board.model.server") } else { t!("board.model.previous") };
            let none = inherited(s, global.stage_models[i].as_ref(), fallback);
            let key = format!("board-settings-project-{}-model", stage.key());
            let control = override_control(s, p, &key, project.stage_models[i].as_ref(), &none, id, format!("{}Model", stage.key()));
            setting(p, &key, super::card::stage_label(*stage), t!("board.settings.projectHint"), control)
    }));
    let none = inherited(s, global.describe_model.as_ref(), t!("board.model.plan"));
    let key = "board-settings-project-describe-model";
    let control = override_control(s, p, key, project.describe_model.as_ref(), &none, id, "describeModel".to_owned());
    rows.push(setting(p, key, t!("board.settings.describeModel"), t!("board.settings.projectHint"), control));
    if super::super::wiki::proactive(s) {
        let none = inherited(s, global.wiki_model.as_ref(), t!("board.model.plan"));
        let key = "board-settings-project-wiki-model";
        let control = override_control(s, p, key, project.wiki_model.as_ref(), &none, id, "wikiModel".to_owned());
        rows.push(setting(p, key, t!("board.settings.wikiModel"), t!("board.settings.projectHint"), control));
    }
    rows
}

/// A project's override picker, and a button that clears it back to inheriting.
fn override_control(s: &App, p: &Pal, key: &str, current: Option<&ModelRef>, none: &str, project: &str, field: String) -> El {
    let (target, name) = (project.to_owned(), field.clone());
    let pick = move |s: &mut App, model: Option<ModelRef>, tx: &mut Tx| {
        source::save_project_settings(s, &target, json!({ name.as_str(): model.as_ref().map(model_json).unwrap_or(Value::Null) }), tx);
    };
    let picker = super::models::inherit_picker(s, p, key, current, none, pick).h(menu_h(s));
    let mut control = row().gap(4.0).center_y().shrink().min_w(0.0).child(picker);
    if current.is_some() {
        let target = project.to_owned();
        let clear = IconButton::new(&ic::XMARK_SMALL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(t!("board.settings.inherit"))
            .on_press(move |s: &mut App, tx: &mut Tx| source::save_project_settings(s, &target, json!({ field.as_str(): Value::Null }), tx))
            .build(&kit(p))
            .key(format!("{key}-clear"))
            .help(t!("board.settings.inherit"))
            .cursor(Cursor::Pointer);
        control = control.child(if compact::on(s) { clear.size(compact::TOUCH, compact::TOUCH) } else { clear });
    }
    control
}

fn project_name(s: &App, id: &str) -> String {
    s.projects.iter().find(|project| project.id == id).map_or_else(|| id.to_owned(), |project| project.name.to_string())
}

/// Picks whose models the section edits: every project's, or one project's overrides.
fn set_scope(s: &mut App, id: Option<String>, tx: &mut Tx) {
    s.kernel.slots.get_mut(&BOARD_STATE).settings.scope = id.clone().map(|id| ProjectScope { id, ..ProjectScope::default() });
    if let Some(id) = id {
        source::load_project_settings(s, &id, tx);
    }
    tx.instant();
}

fn scope_menu(s: &App, p: &Pal, scope: Option<&ProjectScope>) -> El {
    let anchor = "board-settings-scope-menu";
    let open = s.popup().open_at(anchor);
    let current = scope.map(|c| c.id.clone()).unwrap_or_default();
    let name = if current.is_empty() { t!("board.settings.allProjects").to_owned() } else { project_name(s, &current) };
    row()
        .key(anchor)
        .role("button")
        .label(format!("{}: {name}", t!("board.settings.scope")))
        .expanded(open)
        .h(menu_h(s))
        .px(8.0)
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .max_w(280.0)
        .radius(6.0)
        .border(0.5, p.border)
        .focus_default(p)
        .fill(if open { p.pressed } else { Color::TRANSPARENT })
        .hover(if open { p.pressed } else { p.layer2 })
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
            let all = Menu::new(t!("board.settings.scope"))
                .align(Align::End)
                .gap(4.0)
                .item(Item::new("", t!("board.settings.allProjects")).checked(current.is_empty()));
            let menu = s.offered_projects().into_iter().fold(all, |menu, project| {
                menu.item(Item::new(project.id.clone(), project.name.to_string()).checked(project.id == current))
            });
            popup::open(s, menu, anchor, tx, |s: &mut App, picked, tx| {
                if let Some(id) = picked {
                    set_scope(s, (!id.is_empty()).then(|| id.to_owned()), tx);
                }
            });
        })
        .child(text(name).font(CTRL).color(p.text).truncate())
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}

fn autopilot(s: &App, p: &Pal, value: &BoardSettings) -> El {
    let k = &kit(p);
    let st = s.kernel.slots.get(&BOARD_STATE);
    let saving = st.settings.saving;
    let narrow = compact::on(s);
    let size = if narrow { ControlSize::Regular } else { ControlSize::Small };
    let key_control = if value.jev_key {
        let remove = button(t!("board.settings.removeKey"), ButtonVariant::Neutral)
            .control_size(size)
            .disabled(saving)
            .on_press(|s: &mut App, tx: &mut Tx| save(s, json!({ "jevKey": Value::Null }), tx))
            .build(k)
            .key("board-settings-remove-key")
            .cursor(if saving { Cursor::NotAllowed } else { Cursor::Pointer });
        if narrow { remove.h(compact::TOUCH) } else { remove }
    } else {
        let field = TextInput::new(&st.settings.key)
            .secure()
            .spellcheck(false)
            .width(Some(220.0))
            .disabled(saving)
            .placeholder(t!("board.settings.jevKeyPlaceholder"))
            .label(t!("board.settings.jevKey"))
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&BOARD_STATE).settings.key)
            .on_submit(save_key)
            .build(k)
            .key("board-settings-key");
        let can_save = !saving && !st.settings.key.text.trim().is_empty();
        let store = button(t!("board.settings.saveKey"), if saving { ButtonVariant::Loading } else { ButtonVariant::Contrast })
            .control_size(size)
            .disabled(!can_save)
            .on_press(save_key)
            .build(k)
            .key("board-settings-save-key")
            .cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed });
        if narrow {
            let field = field.h(compact::TOUCH).grow(1.0).shrink().min_w(0.0);
            row().w_full().gap(8.0).center_y().child(field).child(store.h(compact::TOUCH))
        } else {
            row().gap(8.0).center_y().child(field).child(store)
        }
    };
    let key_hint = if value.jev_key { t!("board.settings.jevKeySaved") } else { t!("board.settings.jevKeyHint") };
    let plan = switch(p, "board-settings-plan-switch", value.auto_approve_plan)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App, tx: &mut Tx| toggle(s, "autoApprovePlan", |v| v.auto_approve_plan, tx));
    let plan = touch(s, plan);
    let publish = switch(p, "board-settings-publish-switch", value.auto_publish)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App, tx: &mut Tx| toggle(s, "autoPublish", |v| v.auto_publish, tx));
    let publish = touch(s, publish);
    list(
        p,
        "board-settings-autopilot",
        vec![
            setting(p, "board-settings-key-row", t!("board.settings.jevKey"), key_hint, key_control),
            setting(p, "board-settings-autonomy", t!("board.settings.autonomy"), t!("board.settings.autonomyHint"), autonomy(s, p, value.autonomy)),
            setting(p, "board-settings-plan", t!("board.settings.approvePlan"), t!("board.settings.approvePlanHint"), plan),
            setting(p, "board-settings-publish", t!("board.settings.autoPublish"), t!("board.settings.autoPublishHint"), publish),
            curate(s, p, value),
        ],
    )
}

/// "Jev curates wiki proposals": needs a Jev key, since Jev judges with it.
fn curate(s: &App, p: &Pal, value: &BoardSettings) -> El {
    let settings = &s.kernel.slots.get(&BOARD_STATE).settings;
    let key = "board-settings-curate";
    let hint = if settings.wiki_failed {
        t!("board.settings.curateFailed")
    } else if value.jev_key {
        t!("board.settings.curateHint")
    } else {
        t!("board.settings.curateNoKey")
    };
    let control = match settings.wiki {
        None if !settings.wiki_failed => Loader::new().build(&kit(p)).key("board-settings-curate-loading"),
        wiki => {
            let on = wiki.is_some_and(|w| w.auto_curate);
            let enabled = value.jev_key && wiki.is_some() && !settings.wiki_saving;
            let switch = Switch::new(on)
                .web()
                .disabled(!enabled)
                .build(&kit(p))
                .key("board-settings-curate-switch")
                .padding(4.0)
                .labelled_by("title")
                .described_by("about")
                .cursor(if enabled { Cursor::Pointer } else { Cursor::NotAllowed });
            let switch = touch(s, switch);
            if enabled { switch.on_press(move |s: &mut App, tx: &mut Tx| source::save_wiki_settings(s, !on, tx)) } else { switch }
        }
    };
    setting(p, key, t!("board.settings.curate"), hint, control)
}

fn save_key(s: &mut App, tx: &mut Tx) {
    let key = s.kernel.slots.get(&BOARD_STATE).settings.key.text.trim().to_owned();
    if key.is_empty() {
        return;
    }
    save(s, json!({ "jevKey": key }), tx);
}

fn toggle(s: &mut App, field: &str, read: fn(&BoardSettings) -> bool, tx: &mut Tx) {
    let Some(current) = s.kernel.slots.get(&BOARD_STATE).settings.value.as_ref().map(read) else { return };
    save(s, json!({ field: !current }), tx);
}

fn autonomy(s: &App, p: &Pal, current: BoardAutonomy) -> El {
    let anchor = "board-settings-autonomy-menu";
    let open = s.popup().open_at(anchor);
    row()
        .key(anchor)
        .role("button")
        .label(format!("{}: {}", t!("board.settings.autonomy"), autonomy_label(current)))
        .expanded(open)
        .h(menu_h(s))
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .border(0.5, p.border)
        .focus_default(p)
        .fill(if open { p.pressed } else { Color::TRANSPARENT })
        .hover(if open { p.pressed } else { p.layer2 })
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .menu_button(anchor, move |s: &mut App, tx: &mut Tx| {
            let menu = BoardAutonomy::ALL.iter().fold(Menu::new(t!("board.settings.autonomy")).align(Align::End).gap(4.0), |menu, level| {
                menu.item(Item::new(level.key(), autonomy_label(*level)).checked(*level == current))
            });
            popup::open(s, menu, anchor, tx, |s: &mut App, picked, tx| {
                if let Some(level) = picked {
                    save(s, json!({ "autonomy": level }), tx);
                }
            });
        })
        .child(text(autonomy_label(current)).font(CTRL).color(p.text))
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}
