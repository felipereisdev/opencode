//! The scan of the whole project: the button an empty wiki offers, the menu that runs it again, and
//! the line that tells how it is going or how it went.

use opencode_i18n::t;
use opencode_kit::model::{WikiScan, WikiScanState};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::{self, Item, Menu, MenuButton as _, PopupHost as _};
use opencode_ui::widgets::button;
use rune::{Align, Cursor, El, TextStyle, Tx, col, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Loader};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::surfaces::compact;

use super::view::Size;
use super::{Tab, WIKI_STATE};

const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
const MENU: &str = "wiki-more";

/// The empty wiki's call to scan the project, on a server that can.
pub(super) fn start_button(p: &Pal, size: Size) -> El {
    size.build(p, button(t!("wiki.scan.start"), ButtonVariant::Contrast).icon(&ic::MAGNIFYING_GLASS).on_press(super::start_scan))
        .key("wiki-scan-start")
        .cursor(Cursor::Pointer)
}

/// The tab row's menu, where a wiki that has pages keeps the scan. Not shown while one runs.
pub(super) fn menu(s: &App, p: &Pal) -> El {
    let open = s.popup().open_at(MENU);
    IconButton::new(&ic::OUTLINE_DOTS)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(t!("common.moreOptions"))
        .build(&kit(p))
        .key(MENU)
        .help(t!("common.moreOptions"))
        .expanded(open)
        .cursor(Cursor::Pointer)
        .menu_button(MENU, |s: &mut App, tx: &mut Tx| {
            let item = Item::new("scan", t!("wiki.scan.again"));
            popup::open(s, Menu::new(t!("common.moreOptions")).align(Align::End).gap(4.0).item(item), MENU, tx, |s: &mut App, picked, tx| {
                if picked == Some("scan") {
                    super::start_scan(s, tx);
                }
            });
        })
}

/// How the scan is going, or how the last one went until the person closes it.
pub(super) fn line(s: &App, p: &Pal, size: Size) -> Option<El> {
    let st = s.kernel.slots.get(&WIKI_STATE);
    if st.scan_starting {
        return Some(strip(p, Loader::new().size(14.0).build(&kit(p)), t!("wiki.scan.running").to_owned(), None, size));
    }
    let scan = st.scan.as_ref()?;
    if scan.state != WikiScanState::Running && st.scan_closed.as_deref() == Some(scan.session_id.as_str()) {
        return None;
    }
    let glyph = match scan.state {
        WikiScanState::Running => Loader::new().size(14.0).build(&kit(p)),
        WikiScanState::Done => icon(&super::WIKI, 14.0).color(p.icon_muted),
        WikiScanState::Failed => icon(&ic::WARNING, 14.0).color(p.icon_muted),
    };
    Some(strip(p, glyph, words(scan), Some((scan, st.tab)), size))
}

fn words(scan: &WikiScan) -> String {
    let count = match scan.proposals {
        1 => t!("wiki.scan.proposal.one").to_owned(),
        n => t!("wiki.scan.proposal.other", count = n.to_string()).to_owned(),
    };
    match scan.state {
        WikiScanState::Running if scan.proposals == 0 => t!("wiki.scan.running").to_owned(),
        WikiScanState::Running => format!("{} {count}", t!("wiki.scan.running")),
        WikiScanState::Done if scan.proposals == 0 => match &scan.summary {
            Some(summary) => format!("{} {summary}", t!("wiki.scan.nothing")),
            None => t!("wiki.scan.nothing").to_owned(),
        },
        WikiScanState::Done => format!("{} {count}", t!("wiki.scan.done")),
        WikiScanState::Failed => match &scan.error {
            Some(error) => format!("{} {error}", t!("wiki.scan.failed")),
            None => t!("wiki.scan.failed").to_owned(),
        },
    }
}

fn strip(p: &Pal, glyph: El, words: String, scan: Option<(&WikiScan, Tab)>, size: Size) -> El {
    let see = scan.filter(|(scan, tab)| scan.proposals > 0 && *tab == Tab::Pages).map(|_| {
        let see = button(t!("wiki.scan.see"), ButtonVariant::Ghost).on_press(|s: &mut App, tx: &mut Tx| super::set_tab(s, Tab::Proposals, tx));
        size.build(p, see).key("wiki-scan-see").cursor(Cursor::Pointer)
    });
    let session = scan.map(|(scan, _)| {
        let session = scan.session_id.clone();
        let open = button(t!("wiki.proposal.openSession"), ButtonVariant::GhostMuted)
            .icon(&ic::SPEECH_BUBBLE)
            .on_press(move |s: &mut App, tx: &mut Tx| super::open_session(s, &session, tx));
        size.build(p, open).key("wiki-scan-session").cursor(Cursor::Pointer)
    });
    let ended = scan.is_some_and(|(scan, _)| scan.state != WikiScanState::Running);
    if size == Size::Touch {
        let close = ended.then(|| compact::icon_button(p, "wiki-scan-close", &ic::CLOSE, t!("common.dismiss"), super::close_scan));
        // The words start and wrap by the glyph's line, whether or not there is a close button.
        let top = row()
            .w_full()
            .pl(12.0)
            .gap(8.0)
            .child(row().h(compact::TOUCH).center_y().child(glyph))
            .child(text(words).font(BODY).color(p.text).wrap().py(12.0).grow(1.0).shrink().min_w(0.0))
            .children(close);
        let actions = scan.map(|_| row().w_full().px(2.0).gap(8.0).flex_wrap().children(see).children(session));
        return col().key("wiki-scan").role("status").w_full().radius(10.0).fill(p.layer1).child(top).children(actions);
    }
    let line = row()
        .key("wiki-scan")
        .role("status")
        .w_full()
        .px(16.0)
        .pb(10.0)
        .gap(8.0)
        .center_y()
        .child(glyph)
        .child(text(words.clone()).font(BODY).color(p.muted).truncate().help(words).grow(1.0).shrink().min_w(0.0))
        .children(see)
        .children(session);
    if !ended {
        return line;
    }
    line.child(
        IconButton::new(&ic::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(t!("common.dismiss"))
            .on_press(super::close_scan)
            .build(&kit(p))
            .key("wiki-scan-close")
            .help(t!("common.dismiss"))
            .cursor(Cursor::Pointer),
    )
}
