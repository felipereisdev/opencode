//! What the Board and the Wiki share on a phone and on a small touch screen: a page bar, line
//! tabs, 44 pt touch targets and a foot for the page's main actions. [`Shape`] tells how much room
//! there is, from the window alone: a foldable is a [`Shape::Tall`] phone while closed and
//! [`Shape::Open`] once opened, and never asked which device it is. Desktop windows, 768 wide and
//! up with a mouse, never use these.

use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::Pal;
use rune::{Color, Cursor, El, Icon, TextStyle, Tx, col, el, icon, row, text};

use crate::App;

/// The page's side padding.
pub const GUTTER: f32 = 16.0;
/// The least a finger hits reliably.
pub const TOUCH: f32 = 44.0;
/// The page bar's height.
pub const BAR_H: f32 = 52.0;
/// The same beside a sidebar, whose reopening button sits on this height's middle.
const WIDE_BAR_H: f32 = 48.0;

pub const TITLE: TextStyle = TextStyle::new(15.0, 560.0).lh(20.0).tracking(-0.06);
const TAB: TextStyle = TextStyle::new(13.0, 500.0).lh(16.0).tracking(-0.04);
const COUNT: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).features("'tnum' 1");

/// The least page width whose bar holds the tabs too.
const TABS_IN_BAR: f32 = 560.0;
/// The most a page's text and fields spread, for lines that still read well.
pub const MEASURE: f32 = 720.0;
/// Below this, a touch screen with the sidebar open leaves a page too little for the desktop's
/// columns and small buttons (an opened foldable on its side is 951 wide).
const TOUCH_WIDE: f32 = 1024.0;

/// Whether full-page surfaces take their touch layout: a narrow window, or a small touch screen.
pub fn on(s: &App) -> bool {
    let width = s.layout.narrow.width();
    s.narrow() || (session_view::style::touch_controls() && width > 0.0 && width < TOUCH_WIDE && s.fixture_run.stage.is_none())
}

/// The room a touch layout has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shape {
    /// A phone held upright: one column, the main action in a foot.
    Tall,
    /// A phone on its side, whose height is scarce: the foot's actions move into the bar.
    Flat,
    /// An opened foldable, a small tablet: lists show beside what opens from them.
    Open,
}

pub fn shape(s: &App) -> Shape {
    // The height before any keyboard, and none (0) where only the width is measured.
    let (width, height) = (s.layout.narrow.width(), s.layout.narrow.height());
    if height > 0.0 && height < crate::narrow::LANDSCAPE_HEIGHT_BREAKPOINT && width > height {
        return Shape::Flat;
    }
    if width >= 600.0 { Shape::Open } else { Shape::Tall }
}

/// Whether a page `width` wide shows its tabs in its bar.
pub fn tabs_in_bar(width: f32) -> bool {
    width >= TABS_IN_BAR
}

/// `content` in the middle of a page, no wider than [`MEASURE`].
pub fn measured(content: El) -> El {
    col().w_full().items_center().child(content.w_full().max_w(MEASURE))
}

fn rule(p: &Pal) -> El {
    el().w_full().h(0.5).fill(p.border).a11y_hidden()
}

/// The page's top bar, ruled along its foot. Icon buttons at its ends sit flush with [`GUTTER`].
pub fn bar(key: &str, p: &Pal, children: Vec<El>) -> El {
    col()
        .key(key.to_owned())
        .w_full()
        .child(row().w_full().h(BAR_H).px(4.0).center_y().children(children))
        .child(rule(p))
}

/// [`bar`] for a whole page: beside a sidebar it keeps room for, and lines up with, the button
/// that brings a closed sidebar back.
pub fn page_bar(s: &App, key: &str, p: &Pal, children: Vec<El>) -> El {
    if s.narrow() {
        return bar(key, p, children);
    }
    let room = row().pl(12.0).child(crate::view::sidebar::collapsed_slot(s)).mr(-12.0);
    col()
        .key(key.to_owned())
        .w_full()
        .child(row().w_full().h(WIDE_BAR_H).px(4.0).center_y().window_drag().child(room).children(children))
        .child(rule(p))
}

/// A bar's words, taking the room its buttons leave. `inset` stands in for a missing leading button.
pub fn title(p: &Pal, key: &str, words: &str, inset: bool) -> El {
    heading(p, key, words).truncate().grow(1.0).shrink().min_w(0.0).ml(if inset { GUTTER - 4.0 } else { 0.0 })
}

/// A bar's words beside something else that takes the room, such as [`bar_tabs`]: never cut.
pub fn heading(p: &Pal, key: &str, words: &str) -> El {
    text(words.to_owned()).key(key.to_owned()).role("heading").level(1).font(TITLE).color(p.text).ml(GUTTER - 4.0)
}

/// A 44 pt icon button.
pub fn icon_button(p: &Pal, key: &str, glyph: &'static Icon, label: &str, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    row()
        .key(key.to_owned())
        .role("button")
        .label(label.to_owned())
        .size(TOUCH, TOUCH)
        .center()
        .radius(8.0)
        .focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .cursor(Cursor::Pointer)
        .on_press(press)
        .child(icon(glyph, 16.0).color(p.icon))
}

/// One of [`tabs`]' choices. `count` shows after the label, in a quieter ink.
pub struct Tab<'a> {
    pub key: String,
    pub label: &'a str,
    pub count: Option<usize>,
}

/// Why a tab wants the person's eye: a dot on its count (a tab without one shows
/// none), and `words` for a screen reader.
#[derive(Clone, Copy)]
pub struct Mark {
    pub ink: Color,
    pub words: &'static str,
}

/// Line tabs across the page, 44 tall: an equal share each while they fit, scrolled sideways
/// once they don't.
pub fn tabs(p: &Pal, key: &str, label: &str, items: &[Tab<'_>], picked: Option<usize>, pick: impl Fn(&mut App, usize, &mut Tx) + Clone + 'static) -> El {
    marked_tabs(p, key, label, items, &[], picked, pick)
}

/// [`tabs`], each with the [`Mark`] at its place in `marks`, if any.
pub fn marked_tabs(
    p: &Pal,
    key: &str,
    label: &str,
    items: &[Tab<'_>],
    marks: &[Option<Mark>],
    picked: Option<usize>,
    pick: impl Fn(&mut App, usize, &mut Tx) + Clone + 'static,
) -> El {
    col().key(format!("{key}-bar")).w_full().child(strip(p, key, label, items, marks, picked, pick)).child(rule(p))
}

/// [`marked_tabs`] for a page's own bar, taking the room its other buttons leave.
pub fn bar_tabs(
    p: &Pal,
    key: &str,
    label: &str,
    items: &[Tab<'_>],
    marks: &[Option<Mark>],
    picked: Option<usize>,
    pick: impl Fn(&mut App, usize, &mut Tx) + Clone + 'static,
) -> El {
    let strip = strip(p, key, label, items, marks, picked, pick);
    row().key(format!("{key}-bar")).grow(1.0).shrink().min_w(0.0).h_full().child(strip.h_full())
}

fn strip(
    p: &Pal,
    key: &str,
    label: &str,
    items: &[Tab<'_>],
    marks: &[Option<Mark>],
    picked: Option<usize>,
    pick: impl Fn(&mut App, usize, &mut Tx) + Clone + 'static,
) -> El {
    items.iter().enumerate().fold(
        row().key(key.to_owned()).role("tablist").focus_group().label(label.to_owned()).w_full().h(TOUCH).px(4.0).scroll_x(),
        |strip, (i, item)| {
            let on = picked == Some(i);
            let mark = marks.get(i).copied().flatten();
            let mut spoken = item.count.map_or_else(|| item.label.to_owned(), |n| format!("{} {n}", item.label));
            if let Some(mark) = mark {
                spoken = [&spoken, ", ", mark.words].concat();
            }
            let (pick, own) = (pick.clone(), item.key.clone());
            strip.child(
                row()
                    .key(item.key.clone())
                    .role("tab")
                    .label(spoken)
                    .focusable(true)
                    .focus_selected(on)
                    .focus_inset(p)
                    .grow(1.0)
                    .h_full()
                    .px(12.0)
                    .gap(6.0)
                    .center()
                    .hover_group()
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut App, tx: &mut Tx| {
                        tx.scroll_into_view(own.clone());
                        pick(s, i, tx);
                    })
                    .children(on.then(|| el().key("line").pin(Some(8.0), None, Some(8.0), Some(0.0)).h(2.0).radius(1.0).fill(p.text).a11y_hidden()))
                    .child(text(item.label.to_owned()).font(TAB).color(if on { p.text } else { p.muted }).group_color(p.text))
                    // The mark hangs off the count, out of the layout, so it never moves the tabs.
                    .children(item.count.map(|n| {
                        row().child(text(n.to_string()).font(COUNT).color(if on { p.muted } else { p.faint })).children(mark.map(|mark| {
                            el().key("mark").pin(None, Some(-3.0), Some(-7.0), None).size(6.0, 6.0).radius(3.0).fill(mark.ink).a11y_hidden()
                        }))
                    })),
            )
        },
    )
}

/// The page's main actions along its foot, within the thumb's reach, ruled along its top.
/// Give each action [`TOUCH`] height, and the main one `.grow(1.0)`.
pub fn foot(key: &str, p: &Pal, children: Vec<El>) -> El {
    col()
        .key(key.to_owned())
        .w_full()
        .fill(p.bg_base)
        .child(rule(p))
        .child(measured(row().px(GUTTER).py(8.0).gap(8.0).center_y().children(children)))
}
