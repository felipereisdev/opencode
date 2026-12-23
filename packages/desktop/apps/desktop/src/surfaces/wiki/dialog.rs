//! Delete page confirmation, as Automations confirms a delete.

use opencode_i18n::t;
use opencode_ui::dialog::TITLE;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{BODY, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, sized_modal};
use rune::{Cursor, Cx, El, Tx, col, row, spacer, text};
use rune_kit::ButtonVariant;

use crate::App;
use crate::surfaces::compact;

use super::WIKI_STATE;

pub fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let Some((_, title)) = &s.kernel.slots.get(&WIKI_STATE).confirm_delete else { return Vec::new() };
    let k = &kit(p);
    let phone = compact::on(s);
    let cancel = button(t!("wiki.form.cancel"), if phone { ButtonVariant::Neutral } else { ButtonVariant::Ghost })
        .on_press(super::cancel_delete)
        .build(k)
        .key("wiki-delete-cancel")
        .cursor(Cursor::Pointer)
        .autofocus();
    let delete = button(t!("wiki.delete.button"), ButtonVariant::Danger)
        .on_press(|s: &mut App, tx: &mut Tx| {
            super::confirm_delete(s, tx);
            tx.animated();
        })
        .build(k)
        .key("wiki-delete-confirm")
        .cursor(Cursor::Pointer);
    let delete = opencode_ui::widgets::danger_surface(p, delete);
    let card = dialog_card(p, DialogKind::Form)
        .key("wiki-delete-card")
        .role("dialog")
        .label_static(t!("wiki.delete.title"))
        .clip_soft(0.0)
        .modal_tx(true, super::cancel_delete)
        .child(
            col()
                .key("wiki-delete-header")
                .w_full()
                .padding(16.0)
                .gap(4.0)
                .child(text(t!("wiki.delete.title")).font(TITLE).color(p.text))
                .child(text(t!("wiki.delete.confirm", title = title.clone())).font(BODY).color(p.muted).wrap().w_full()),
        )
        .child(if phone {
            let half = |button: El| button.h(compact::TOUCH).flex_basis(0.0).grow(1.0);
            row().key("wiki-delete-footer").w_full().padding(16.0).gap(16.0).child(half(cancel)).child(half(delete))
        } else {
            row().key("wiki-delete-footer").w_full().padding(16.0).gap(8.0).child(spacer()).child(cancel).child(delete)
        });
    sized_modal("wiki-delete-dialog", p, DialogSize::Normal, Fit::Content, dialog_window(cx, s.effective_zoom()), card)
}
