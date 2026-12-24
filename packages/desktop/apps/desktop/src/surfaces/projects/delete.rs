//! The question before a project is removed, saying what stays.

use opencode_i18n::t;
use opencode_ui::dialog::TITLE;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{BODY, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal};
use rune::{Cursor, Cx, El, Tx, col, row, spacer, text};
use rune_kit::ButtonVariant;

use crate::App;
use crate::surfaces::compact;

use super::PROJECTS_STATE;

pub fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let st = s.kernel.slots.get(&PROJECTS_STATE);
    let Some(project) = st.confirm_delete.as_ref().and_then(|id| st.projects.iter().find(|project| project.id == *id)) else { return Vec::new() };
    let k = &kit(p);
    let phone = compact::on(s);
    let cancel = button(t!("projects.form.cancel"), if phone { ButtonVariant::Neutral } else { ButtonVariant::Ghost })
        .on_press(super::cancel_delete)
        .build(k)
        .key("projects-delete-cancel")
        .cursor(Cursor::Pointer)
        .autofocus();
    let delete = button(t!("projects.delete.button"), ButtonVariant::Danger)
        .on_press(|s: &mut App, tx: &mut Tx| super::confirm_delete(s, tx))
        .build(k)
        .key("projects-delete-confirm")
        .cursor(Cursor::Pointer);
    let delete = opencode_ui::widgets::danger_surface(p, delete);
    let card = dialog_card(p, DialogKind::Form)
        .key("projects-delete-card")
        .role("dialog")
        .label_static(t!("projects.delete.title"))
        .clip_soft(0.0)
        .modal_tx(true, super::cancel_delete)
        .child(
            col()
                .key("projects-delete-header")
                .w_full()
                .padding(16.0)
                .gap(4.0)
                .child(text(t!("projects.delete.title")).font(TITLE).color(p.text))
                .child(text(t!("projects.delete.confirm", name = project.name.clone())).font(BODY).color(p.muted).wrap().w_full()),
        )
        .child(if phone {
            let half = |button: El| button.h(compact::TOUCH).flex_basis(0.0).grow(1.0);
            row().key("projects-delete-footer").w_full().padding(16.0).gap(16.0).child(half(cancel)).child(half(delete))
        } else {
            row().key("projects-delete-footer").w_full().padding(16.0).gap(8.0).child(spacer()).child(cancel).child(delete)
        });
    sized_modal("projects-delete-dialog", p, DialogSize::Normal, Fit::Content, dialog_window(cx, s.effective_zoom()), card)
}
