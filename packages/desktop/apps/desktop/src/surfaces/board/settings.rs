//! Settings › Board: the models the board's agents use, and Jev's autopilot for approvals. Served
//! as a settings plugin page (`source::SETTINGS_PAGE`) so it lives with the board.

use opencode_feature_settings::{list, section, setting, switch};
use opencode_i18n::t;
use opencode_kit::client::model_json;
use opencode_kit::model::{BoardAutonomy, BoardSettings, ModelRef, TASK_STAGES, TaskStage};
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::button;
use rune::{Align, Color, Cursor, El, TextStyle, Tx, col, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Loader, TextInput};
use rune_theme_opencode::icons as ic;
use serde_json::{Value, json};

use crate::App;

use super::{BOARD_STATE, source};

const CTRL: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

fn autonomy_label(level: BoardAutonomy) -> &'static str {
    match level {
        BoardAutonomy::Off => t!("board.settings.autonomy.off"),
        BoardAutonomy::Cautious => t!("board.settings.autonomy.cautious"),
        BoardAutonomy::Balanced => t!("board.settings.autonomy.balanced"),
        BoardAutonomy::High => t!("board.settings.autonomy.high"),
    }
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
    let st = s.kernel.slots.get(&BOARD_STATE);
    let Some(value) = &st.settings.value else {
        let loading = row().gap(8.0).center_y().child(Loader::new().build(&kit(p))).child(text(t!("board.settings.loading")).font(CTRL).color(p.muted));
        return (title, description, col().w_full().child(loading), None);
    };
    let body = col().key("board-settings").w_full().gap(32.0).child(models(s, p, value)).child(autopilot(s, p, value));
    (title, description, body, None)
}

fn models(s: &App, p: &Pal, value: &BoardSettings) -> El {
    let mut rows: Vec<El> = TASK_STAGES
        .iter()
        .enumerate()
        .map(|(i, stage)| {
            let none = if i == 0 { t!("board.model.server") } else { t!("board.model.previous") };
            let key = format!("board-settings-{}-model", stage.key());
            let picker = super::models::picker(s, p, &key, value.stage_models[i].as_ref(), none, model_change(format!("{}Model", stage.key())));
            setting(p, &key, super::card::stage_label(*stage), stage_hint(*stage), picker)
        })
        .collect();
    let describe = super::models::picker(
        s,
        p,
        "board-settings-describe-model",
        value.describe_model.as_ref(),
        t!("board.model.plan"),
        model_change("describeModel".to_owned()),
    );
    rows.push(setting(p, "board-settings-describe-model", t!("board.settings.describeModel"), t!("board.settings.describeModelHint"), describe));
    section(p, t!("board.settings.models"), list(p, "board-settings-models", rows))
}

fn autopilot(s: &App, p: &Pal, value: &BoardSettings) -> El {
    let k = &kit(p);
    let st = s.kernel.slots.get(&BOARD_STATE);
    let saving = st.settings.saving;
    let key_control = if value.jev_key {
        button(t!("board.settings.removeKey"), ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .disabled(saving)
            .on_press(|s: &mut App, tx: &mut Tx| save(s, json!({ "jevKey": Value::Null }), tx))
            .build(k)
            .key("board-settings-remove-key")
            .cursor(if saving { Cursor::NotAllowed } else { Cursor::Pointer })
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
            .control_size(ControlSize::Small)
            .disabled(!can_save)
            .on_press(save_key)
            .build(k)
            .key("board-settings-save-key")
            .cursor(if can_save { Cursor::Pointer } else { Cursor::NotAllowed });
        row().gap(8.0).center_y().child(field).child(store)
    };
    let key_hint = if value.jev_key { t!("board.settings.jevKeySaved") } else { t!("board.settings.jevKeyHint") };
    let plan = switch(p, "board-settings-plan-switch", value.auto_approve_plan)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App, tx: &mut Tx| toggle(s, "autoApprovePlan", |v| v.auto_approve_plan, tx));
    let publish = switch(p, "board-settings-publish-switch", value.auto_publish)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App, tx: &mut Tx| toggle(s, "autoPublish", |v| v.auto_publish, tx));
    section(
        p,
        t!("board.settings.autopilot"),
        list(
            p,
            "board-settings-autopilot",
            vec![
                setting(p, "board-settings-key-row", t!("board.settings.jevKey"), key_hint, key_control),
                setting(p, "board-settings-autonomy", t!("board.settings.autonomy"), t!("board.settings.autonomyHint"), autonomy(s, p, value.autonomy)),
                setting(p, "board-settings-plan", t!("board.settings.approvePlan"), t!("board.settings.approvePlanHint"), plan),
                setting(p, "board-settings-publish", t!("board.settings.autoPublish"), t!("board.settings.autoPublishHint"), publish),
            ],
        ),
    )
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
        .h(28.0)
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
