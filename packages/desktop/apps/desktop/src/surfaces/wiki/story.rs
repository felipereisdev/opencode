//! Wiki scenes with demo pages and proposals, so the layout can be checked with
//! `--scene wiki --snap`.

use opencode_kit::model::{
    WikiDecider, WikiDecision, WikiPage, WikiPageSummary, WikiProposal, WikiProposalKind, WikiProposalStatus, WikiScan, WikiScanState, WikiSearchHit, WikiVersion,
};
use rune::TextEdit;

use crate::{App, Route};

use super::source::Fetch;
use super::{Filter, Form, Mode, Tab, Versions, WIKI_STATE};

const MINUTE: i64 = 60_000;

fn summary(slug: &str, title: &str, summary: &str, version: u64, ago: i64, now: i64) -> WikiPageSummary {
    WikiPageSummary {
        id: format!("wpg_{slug}"),
        project_id: "prj".to_owned(),
        slug: slug.to_owned(),
        title: title.to_owned(),
        summary: summary.to_owned(),
        version,
        created: now - ago * 4,
        updated: now - ago,
    }
}

const ARCHITECTURE: &str = "## Overview\n\nLumen is a Bun monorepo: `api/` serves the HTTP API, `web/` is the dashboard and `worker/` runs queued jobs.\n\n## Invariants\n\n- The API never talks to the worker directly; jobs go through the `deliveries` queue.\n- Every table has `created_at` and `updated_at` in UTC.\n- Money is stored in cents as `bigint`, never as a float.\n\n## Where things live\n\n| Area | Path |\n|---|---|\n| Routes | `api/src/routes/` |\n| Jobs | `worker/src/jobs/` |\n| Schema | `db/schema.ts` |";

const COMMANDS: &str = "## Build\n\n```sh\nbun install\nbun run build\n```\n\n## Test\n\nRun the unit tests from the package you changed, never from the root:\n\n```sh\ncd api && bun test\n```\n\nThe end-to-end suite needs Postgres running:\n\n```sh\ndocker compose up -d db\nbun run test:e2e\n```\n\n## Pitfalls\n\n- `bun test` from the root picks up the web snapshots and fails on CI fonts.\n- `test:e2e` resets the database; do not point it at a shared one.";

fn pages(now: i64) -> Vec<WikiPageSummary> {
    vec![
        summary("architecture", "Architecture", "How the API, the worker and the dashboard fit together, and the rules they keep.", 4, 3 * MINUTE, now),
        summary("auth-tokens", "Auth tokens", "Session tokens rotate every 24 hours; refresh tokens live in an httpOnly cookie.", 2, 90 * MINUTE, now),
        summary("build-and-test", "Build and test", "Commands to build and test each package, and the pitfalls on CI.", 7, 26 * MINUTE, now),
        summary("database-migrations", "Database migrations", "Write migrations with Drizzle Kit, never edit one that shipped, and run them before the API starts.", 3, 3 * 24 * 60 * MINUTE, now),
        summary("release-process", "Release process", "Tag from main, let CI publish, then announce in #releases.", 1, 9 * 24 * 60 * MINUTE, now),
        summary("webhook-retries", "Webhook retries", "Deliveries retry 5 times with exponential backoff; 4xx other than 429 is final.", 2, 45 * MINUTE, now),
    ]
}

fn page(info: &WikiPageSummary, content: &str) -> WikiPage {
    WikiPage { info: info.clone(), content: content.to_owned() }
}

#[allow(clippy::too_many_arguments)]
fn proposal(id: &str, kind: WikiProposalKind, slug: &str, title: &str, rationale: &str, content: &str, ago: i64, now: i64) -> WikiProposal {
    WikiProposal {
        id: id.to_owned(),
        project_id: "prj".to_owned(),
        kind,
        page_id: (kind != WikiProposalKind::Create).then(|| format!("wpg_{slug}")),
        slug: slug.to_owned(),
        title: title.to_owned(),
        summary: String::new(),
        content: content.to_owned(),
        base_version: (kind != WikiProposalKind::Create).then_some(7),
        rationale: rationale.to_owned(),
        status: WikiProposalStatus::Pending,
        by_agent: true,
        session_id: Some(format!("ses_{id}")),
        task_id: None,
        decision: None,
        created: now - ago,
        updated: now - ago,
    }
}

fn proposals(now: i64) -> Vec<WikiProposal> {
    let mut update = proposal(
        "wpr_1",
        WikiProposalKind::Update,
        "build-and-test",
        "Build and test",
        "The e2e suite now needs Redis too; the page only mentions Postgres, so the next agent will hit the same failure.",
        "## Build\n\n```sh\nbun install\nbun run build\n```\n\n## Test\n\nThe end-to-end suite needs Postgres and Redis running:\n\n```sh\ndocker compose up -d db redis\nbun run test:e2e\n```",
        12 * MINUTE,
        now,
    );
    update.summary = "Commands to build and test each package, and the services the e2e suite needs.".to_owned();
    update.decision = Some(WikiDecision { by: WikiDecider::Jev, detail: Some("Jev did not answer in time".to_owned()) });
    let mut create = proposal(
        "wpr_2",
        WikiProposalKind::Create,
        "feature-flags",
        "Feature flags",
        "Flags are read from `flags.json` at boot and cached; a change needs a restart. Two tasks lost time on this.",
        "## How flags work\n\n- `flags.json` is read once at boot.\n- `isEnabled(name)` reads the cache.\n- A change needs a restart of the API and the worker.",
        40 * MINUTE,
        now,
    );
    create.summary = "Flags load from flags.json at boot; changing one needs a restart.".to_owned();
    let delete = proposal(
        "wpr_3",
        WikiProposalKind::Delete,
        "release-process",
        "Release process",
        "The release process moved to the shared handbook; this page is out of date and contradicts it.",
        "",
        2 * 60 * MINUTE,
        now,
    );
    vec![update, create, delete]
}

fn decided(now: i64) -> Vec<WikiProposal> {
    let mut a = proposal("wpr_4", WikiProposalKind::Update, "webhook-retries", "Webhook retries", "Retries stop on a 410; the page said they continue.", "", 3 * 60 * MINUTE, now);
    a.status = WikiProposalStatus::Accepted;
    a.decision = Some(WikiDecision { by: WikiDecider::Jev, detail: Some("durable 92%, sensitive 1%, loss 3%".to_owned()) });
    let mut b = proposal("wpr_5", WikiProposalKind::Create, "fix-checkout-test", "Fix for the checkout test", "Notes from fixing the flaky checkout test today.", "", 5 * 60 * MINUTE, now);
    b.status = WikiProposalStatus::Rejected;
    b.decision = Some(WikiDecision { by: WikiDecider::Jev, detail: Some("it is not durable knowledge (durable 9%, sensitive 1%)".to_owned()) });
    vec![a, b]
}

pub(in crate::surfaces) fn setup_default(s: &mut App) {
    crate::scenes::open_scene(s);
    s.finish_stream();
    crate::scenes::side_tabs(s);
    *s.route = Route::Wiki;
    let now = *s.now_ms;
    let project = s.projects.first().map(|p| p.id.clone());
    let server = crate::servers::runtime::active(s).clone();
    let list = pages(now);
    let first = page(&list[0], ARCHITECTURE);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.project = project;
    st.server = Some(server);
    st.selected = Some(first.info.slug.clone());
    st.page = Some(first);
    st.pages = list;
    st.pending = proposals(now);
    st.fetch = Fetch::Loaded;
    st.deleted = Versions::Loaded(vec![version("wpv_9", "old-ci", "Old CI", "How the Jenkins pipeline ran.", "## Jenkins\n\nThe pipeline lived in `ci/Jenkinsfile`.", 3, 50 * MINUTE, now)]);
    st.next_poll.set(f64::MAX);
}

#[allow(clippy::too_many_arguments)]
fn version(id: &str, slug: &str, title: &str, summary: &str, content: &str, version: u64, ago: i64, now: i64) -> WikiVersion {
    WikiVersion {
        id: id.to_owned(),
        slug: slug.to_owned(),
        title: title.to_owned(),
        summary: summary.to_owned(),
        content: content.to_owned(),
        version,
        replaced: now - ago,
    }
}

/// A page's earlier versions, the newest one open.
pub(in crate::surfaces) fn setup_history(s: &mut App) {
    setup_page(s);
    let now = *s.now_ms;
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.mode = Mode::History;
    let about = "Commands to build and test each package.";
    st.versions = Versions::Loaded(vec![
        version("wpv_6", "build-and-test", "Build and test", about, COMMANDS, 6, 26 * MINUTE, now),
        version("wpv_5", "build-and-test", "Build and test", about, "## Build\n\nRun `bun run build`.", 5, 3 * 60 * MINUTE, now),
    ]);
    st.expanded = vec!["wpv_5".to_owned()];
}

/// The deleted pages, open from the Pages tab.
pub(in crate::surfaces) fn setup_deleted(s: &mut App) {
    setup_default(s);
    s.kernel.slots.get_mut(&WIKI_STATE).mode = Mode::Deleted;
}

/// A page with code blocks and a list, selected from the middle of the list.
pub(in crate::surfaces) fn setup_page(s: &mut App) {
    setup_default(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    let info = st.pages.iter().find(|p| p.slug == "build-and-test").cloned().unwrap_or_default();
    st.mode = Mode::Page;
    st.selected = Some(info.slug.clone());
    st.page = Some(page(&info, COMMANDS));
}

/// Editing a page whose save came back stale.
pub(in crate::surfaces) fn setup_edit(s: &mut App) {
    setup_page(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    let Some(current) = st.page.clone() else { return };
    st.mode = Mode::Edit;
    st.form = Form {
        title: TextEdit::new(&current.info.title),
        summary: TextEdit::new(&current.info.summary),
        content: TextEdit::new(&current.content),
        base_version: current.info.version,
        slug_of: current.info.slug.clone(),
        error: Some("The page changed since version 7. Reload it and apply your edit again.".to_owned()),
        ..Form::default()
    };
}

/// Long names all over: the page's title and slug, and a proposal's.
pub(in crate::surfaces) fn setup_long(s: &mut App) {
    setup_page(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    let title = "How deliveries are retried, deduplicated and reported across the worker and the webhooks dashboard";
    let slug = "how-deliveries-are-retried-deduplicated-and-reported-across-the-worker";
    if let Some(page) = &mut st.page {
        page.info.title = title.to_owned();
        page.info.slug = slug.to_owned();
    }
    st.selected = Some(slug.to_owned());
    if let Some(proposal) = st.pending.first_mut() {
        proposal.title = title.to_owned();
        proposal.slug = slug.to_owned();
    }
}

/// The first page, still without a word.
pub(in crate::surfaces) fn setup_new(s: &mut App) {
    setup_default(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.mode = Mode::New;
    st.form = Form::default();
}

/// Deleting the open page, waiting for the person to confirm.
pub(in crate::surfaces) fn setup_delete(s: &mut App) {
    setup_page(s);
    s.kernel.slots.get_mut(&WIKI_STATE).confirm_delete = Some(("build-and-test".to_owned(), "Build and test".to_owned()));
    opencode_kernel::AppOverlays::on_overlay_opened(s, super::DELETE_OVERLAY_ID, None);
}

/// A page opened from the list that was deleted elsewhere meanwhile.
pub(in crate::surfaces) fn setup_missing(s: &mut App) {
    setup_page(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.page = None;
    st.page_missing = true;
}

/// Search hits for "migration" in place of the list.
pub(in crate::surfaces) fn setup_search(s: &mut App) {
    setup_default(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.query = TextEdit::new("migration");
    st.searched = "migration".to_owned();
    st.hits = vec![
        WikiSearchHit {
            slug: "database-migrations".into(),
            title: "Database migrations".into(),
            summary: String::new(),
            section: Some("Writing a migration".into()),
            snippet: "…generate the migration with `bunx drizzle-kit generate`, review the SQL, and never edit a migration that already shipped; write a new one instead…".into(),
            score: 8.4,
        },
        WikiSearchHit {
            slug: "release-process".into(),
            title: "Release process".into(),
            summary: String::new(),
            section: Some("Before tagging".into()),
            snippet: "…make sure every migration ran on staging before you tag the release…".into(),
            score: 3.1,
        },
        WikiSearchHit {
            slug: "architecture".into(),
            title: "Architecture".into(),
            summary: String::new(),
            section: None,
            snippet: "…the API runs pending migrations at boot, before it accepts requests…".into(),
            score: 1.7,
        },
    ];
    let info = st.pages.iter().find(|p| p.slug == "database-migrations").cloned().unwrap_or_default();
    st.selected = Some(info.slug.clone());
    st.page = Some(page(&info, "## Writing a migration\n\n1. Change `db/schema.ts`.\n2. Run `bunx drizzle-kit generate`.\n3. Review the SQL it wrote.\n\nNever edit a migration that already shipped; write a new one instead.\n\n## Running\n\nThe API runs pending migrations at boot, before it accepts requests."));
}

/// The pending proposals, the update one open on its preview.
pub(in crate::surfaces) fn setup_proposals(s: &mut App) {
    setup_default(s);
    let now = *s.now_ms;
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.tab = Tab::Proposals;
    st.expanded = vec!["wpr_1".to_owned()];
    let info = st.pages.iter().find(|p| p.slug == "build-and-test").cloned().unwrap_or_default();
    st.currents.insert(info.slug.clone(), Some(page(&info, COMMANDS)));
    st.decided = Some(decided(now));
}

pub(in crate::surfaces) fn setup_decided(s: &mut App) {
    setup_proposals(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.filter = Filter::Decided;
    st.expanded.clear();
}

/// A project without pages yet.
pub(in crate::surfaces) fn setup_empty(s: &mut App) {
    setup_default(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.pages.clear();
    st.pending.clear();
    st.selected = None;
    st.page = None;
}

/// An empty wiki on a server that can scan the project.
pub(in crate::surfaces) fn setup_scan_empty(s: &mut App) {
    setup_empty(s);
    crate::session::meta::flags::set_fixture(s, None, "wiki_proactive", true);
}

/// The first scan under way, its first proposals already in.
pub(in crate::surfaces) fn setup_scan_running(s: &mut App) {
    setup_scan_empty(s);
    let now = *s.now_ms;
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    st.pending = proposals(now);
    st.scan = Some(WikiScan { session_id: "ses_scan".to_owned(), proposals: st.pending.len() as u64, started: now - MINUTE, ..WikiScan::default() });
}

/// A scan of a wiki that has pages, just done.
pub(in crate::surfaces) fn setup_scan_done(s: &mut App) {
    setup_default(s);
    crate::session::meta::flags::set_fixture(s, None, "wiki_proactive", true);
    let now = *s.now_ms;
    s.kernel.slots.get_mut(&WIKI_STATE).scan = Some(WikiScan {
        state: WikiScanState::Done,
        session_id: "ses_scan".to_owned(),
        proposals: 6,
        summary: Some("Six pages proposed.".to_owned()),
        started: now - 9 * MINUTE,
        ended: Some(now - MINUTE),
        error: None,
    });
}

/// A scan that broke off.
pub(in crate::surfaces) fn setup_scan_failed(s: &mut App) {
    setup_scan_done(s);
    let st = s.kernel.slots.get_mut(&WIKI_STATE);
    if let Some(scan) = &mut st.scan {
        scan.state = WikiScanState::Failed;
        scan.error = Some("The wiki agent failed: usage limit reached".to_owned());
    }
}
