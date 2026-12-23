//! Task spend and token readouts for board cards and task pages.

use opencode_i18n::t;
use opencode_kit::model::TaskUsage;
use opencode_plugin_runtime::i18n::number as format_number;
use opencode_plugin_spec::{NumberFormat, NumberNotation};
use opencode_ui::palette::Pal;
use rune::{El, TextStyle, row, text};

const PRIMARY: TextStyle = TextStyle::new(12.0, 500.0).lh(16.0).features("'tnum' 1");
const DETAIL: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).features("'tnum' 1");

fn format_cost(cost: f64) -> Option<String> {
    if !cost.is_finite() || cost <= 0.0 {
        return None;
    }
    if cost < 0.01 {
        return Some(format!("<{}", opencode_i18n::usd(0.01, 2)));
    }
    Some(opencode_i18n::usd(cost, 2))
}

fn format_compact_tokens(total: u64) -> String {
    let digits = format_number(
        total as f64,
        &NumberFormat { notation: Some(NumberNotation::Compact), ..Default::default() },
    );
    if total == 1 {
        t!("board.usage.token", count = digits)
    } else {
        t!("board.usage.tokens", count = digits)
    }
}

fn format_full_tokens(total: u64) -> String {
    let digits = opencode_i18n::integer(total.min(i64::MAX as u64) as i64);
    if total == 1 {
        t!("board.usage.token", count = digits)
    } else {
        t!("board.usage.tokens", count = digits)
    }
}

/// The quiet single figure on a board card: USD spend when paid, compact token total when free,
/// or nothing before any model call has reported usage.
pub fn card_label(usage: &TaskUsage) -> Option<String> {
    if let Some(cost) = format_cost(usage.cost) {
        return Some(cost);
    }
    let total = usage.total_tokens();
    (total > 0).then(|| format_compact_tokens(total))
}

/// The wrapping spend and token breakdown row in the task page summary.
pub fn detail_row(p: &Pal, usage: &TaskUsage) -> Option<El> {
    let cost = format_cost(usage.cost);
    let total = usage.total_tokens();
    if cost.is_none() && total == 0 {
        return None;
    }

    let mut summary = row().gap(6.0).center_y();
    if let Some(cost_text) = &cost {
        summary = summary.child(text(cost_text.clone()).font(PRIMARY).color(p.text));
    }
    if cost.is_some() && total > 0 {
        summary = summary.child(text("\u{00b7}").font(DETAIL).color(p.muted));
    }
    if total > 0 {
        let style = if cost.is_some() { DETAIL } else { PRIMARY };
        summary = summary.child(text(format_full_tokens(total)).font(style).color(p.text));
    }

    let mut out = row()
        .key("board-detail-usage")
        .w_full()
        .gap(12.0)
        .flex_wrap()
        .center_y()
        .child(summary);

    if total > 0 {
        let tokens = usage.tokens;
        let parts = [
            (t!("board.usage.input"), tokens.input),
            (t!("board.usage.output"), tokens.output),
            (t!("board.usage.reasoning"), tokens.reasoning),
            (t!("board.usage.cacheRead"), tokens.cache_read),
            (t!("board.usage.cacheWrite"), tokens.cache_write),
        ];
        for (label, count) in parts {
            let digits = opencode_i18n::integer(count.min(i64::MAX as u64) as i64);
            out = out.child(
                row()
                    .gap(4.0)
                    .center_y()
                    .child(text(label).font(DETAIL).color(p.muted))
                    .child(text(digits).font(DETAIL).color(p.text)),
            );
        }
    }

    Some(out)
}
