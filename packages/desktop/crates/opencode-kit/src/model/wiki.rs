//! The project wiki from the fork's `/api/experimental/wiki` routes (`packages/schema/src/wiki.ts`):
//! durable pages agents search and read through tools, and the changes they propose.

use serde_json::Value;

/// A page without its content (`Wiki.PageSummary`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WikiPageSummary {
    pub id: String,
    pub project_id: String,
    pub slug: String,
    pub title: String,
    pub summary: String,
    /// Starts at 1 and grows on every change; an edit sends it back as `baseVersion`.
    pub version: u64,
    pub created: i64,
    pub updated: i64,
}

/// A page with its Markdown (`Wiki.Page`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WikiPage {
    pub info: WikiPageSummary,
    pub content: String,
}

/// A page edit; `None` fields stay as they are.
#[derive(Clone, Debug, Default)]
pub struct WikiPageEdit {
    pub title: Option<String>,
    pub summary: Option<String>,
    pub content: Option<String>,
}

/// What a page said before a change replaced it or a deletion removed it (`Wiki.Version`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WikiVersion {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub summary: String,
    pub content: String,
    pub version: u64,
    pub replaced: i64,
}

/// One search result (`Wiki.SearchHit`): the best-matching section's snippet, never the content.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WikiSearchHit {
    pub slug: String,
    pub title: String,
    pub summary: String,
    pub section: Option<String>,
    pub snippet: String,
    pub score: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WikiProposalKind {
    Create,
    Update,
    Delete,
}

impl WikiProposalKind {
    fn parse(s: &str) -> Self {
        match s {
            "update" => Self::Update,
            "delete" => Self::Delete,
            _ => Self::Create,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WikiProposalStatus {
    #[default]
    Pending,
    Accepted,
    Rejected,
}

impl WikiProposalStatus {
    fn parse(s: &str) -> Self {
        match s {
            "accepted" => Self::Accepted,
            "rejected" => Self::Rejected,
            _ => Self::Pending,
        }
    }

    /// The `status` query value.
    pub const fn key(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::Rejected => "rejected",
        }
    }
}

/// Who decided a proposal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WikiDecider {
    User,
    Jev,
}

/// Who decided, and why when Jev left a word (`Wiki.Proposal.decision`).
#[derive(Clone, Debug, PartialEq)]
pub struct WikiDecision {
    pub by: WikiDecider,
    pub detail: Option<String>,
}

/// A proposed change to a page (`Wiki.Proposal`).
#[derive(Clone, Debug, PartialEq)]
pub struct WikiProposal {
    pub id: String,
    pub project_id: String,
    pub kind: WikiProposalKind,
    pub page_id: Option<String>,
    pub slug: String,
    pub title: String,
    pub summary: String,
    pub content: String,
    pub base_version: Option<u64>,
    pub rationale: String,
    pub status: WikiProposalStatus,
    /// Whether an agent wrote it (`author: "agent"`); otherwise the person did.
    pub by_agent: bool,
    pub session_id: Option<String>,
    pub task_id: Option<String>,
    /// Set once decided, or while pending when Jev could not decide.
    pub decision: Option<WikiDecision>,
    pub created: i64,
    pub updated: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WikiScanState {
    #[default]
    Running,
    Done,
    Failed,
}

/// The project's last scan (`Wiki.Scan`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WikiScan {
    pub state: WikiScanState,
    pub session_id: String,
    /// Proposals it has made so far.
    pub proposals: u64,
    /// The agent's closing words, once done.
    pub summary: Option<String>,
    pub error: Option<String>,
    pub started: i64,
    pub ended: Option<i64>,
}

fn string(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn time(v: &Value, key: &str) -> i64 {
    v.get("time").and_then(|t| t.get(key)).and_then(Value::as_i64).unwrap_or(0)
}

/// `{ data: [...] }` or the bare array.
fn items(v: &Value) -> &[Value] {
    v.get("data").and_then(Value::as_array).or_else(|| v.as_array()).map(Vec::as_slice).unwrap_or_default()
}

/// `{ data: {...} }` or the bare object.
fn object(v: &Value) -> &Value {
    v.get("data").filter(|d| d.is_object()).unwrap_or(v)
}

fn summary_of(v: &Value) -> Option<WikiPageSummary> {
    Some(WikiPageSummary {
        id: string(v, "id")?,
        project_id: text(v, "projectID"),
        slug: string(v, "slug")?,
        title: text(v, "title"),
        summary: text(v, "summary"),
        version: v.get("version").and_then(Value::as_u64).unwrap_or(1),
        created: time(v, "created"),
        updated: time(v, "updated"),
    })
}

/// Parses `Wiki.PageSummary[]`, enveloped or bare.
pub fn parse_wiki_pages(v: &Value) -> Vec<WikiPageSummary> {
    items(v).iter().filter_map(summary_of).collect()
}

/// Parses one `Wiki.Page`, enveloped or bare.
pub fn parse_wiki_page(v: &Value) -> Option<WikiPage> {
    let v = object(v);
    Some(WikiPage { info: summary_of(v)?, content: text(v, "content") })
}

/// Parses `Wiki.Version[]`, enveloped or bare.
pub fn parse_wiki_versions(v: &Value) -> Vec<WikiVersion> {
    items(v)
        .iter()
        .filter_map(|h| {
            Some(WikiVersion {
                id: string(h, "id")?,
                slug: text(h, "slug"),
                title: text(h, "title"),
                summary: text(h, "summary"),
                content: text(h, "content"),
                version: h.get("version").and_then(Value::as_u64).unwrap_or(1),
                replaced: time(h, "replaced"),
            })
        })
        .collect()
}

/// Parses `Wiki.SearchHit[]`, enveloped or bare.
pub fn parse_wiki_hits(v: &Value) -> Vec<WikiSearchHit> {
    items(v)
        .iter()
        .filter_map(|h| {
            Some(WikiSearchHit {
                slug: string(h, "slug")?,
                title: text(h, "title"),
                summary: text(h, "summary"),
                section: string(h, "section"),
                snippet: text(h, "snippet"),
                score: h.get("score").and_then(Value::as_f64).unwrap_or(0.0),
            })
        })
        .collect()
}

fn proposal_of(v: &Value) -> Option<WikiProposal> {
    let decision = v.get("decision").filter(|d| d.is_object()).map(|d| WikiDecision {
        by: if d.get("by").and_then(Value::as_str) == Some("jev") { WikiDecider::Jev } else { WikiDecider::User },
        detail: string(d, "detail"),
    });
    Some(WikiProposal {
        id: string(v, "id")?,
        project_id: text(v, "projectID"),
        kind: WikiProposalKind::parse(v.get("kind").and_then(Value::as_str).unwrap_or_default()),
        page_id: string(v, "pageID"),
        slug: text(v, "slug"),
        title: text(v, "title"),
        summary: text(v, "summary"),
        content: text(v, "content"),
        base_version: v.get("baseVersion").and_then(Value::as_u64),
        rationale: text(v, "rationale"),
        status: WikiProposalStatus::parse(v.get("status").and_then(Value::as_str).unwrap_or_default()),
        by_agent: v.get("author").and_then(Value::as_str) != Some("user"),
        session_id: string(v, "sessionID"),
        task_id: string(v, "taskID"),
        decision,
        created: time(v, "created"),
        updated: time(v, "updated"),
    })
}

/// Parses `Wiki.Proposal[]`, enveloped or bare.
pub fn parse_wiki_proposals(v: &Value) -> Vec<WikiProposal> {
    items(v).iter().filter_map(proposal_of).collect()
}

/// Parses one `Wiki.Proposal`, enveloped or bare.
pub fn parse_wiki_proposal(v: &Value) -> Option<WikiProposal> {
    proposal_of(object(v))
}

/// Parses one `Wiki.Scan`, enveloped or bare; `None` before the project's first.
pub fn parse_wiki_scan(v: &Value) -> Option<WikiScan> {
    let v = object(v);
    Some(WikiScan {
        state: match v.get("state").and_then(Value::as_str)? {
            "done" => WikiScanState::Done,
            "failed" => WikiScanState::Failed,
            _ => WikiScanState::Running,
        },
        session_id: text(v, "sessionID"),
        proposals: v.get("proposals").and_then(Value::as_u64).unwrap_or(0),
        summary: string(v, "summary"),
        error: string(v, "error"),
        started: time(v, "started"),
        ended: v.get("time").and_then(|t| t.get("ended")).and_then(Value::as_i64),
    })
}
