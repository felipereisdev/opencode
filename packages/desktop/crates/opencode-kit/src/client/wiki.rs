//! Project wiki endpoints (`/api/experimental/wiki/:projectID/*`, the fork's
//! `packages/protocol/src/groups/wiki.ts`). The wiki's settings live with the board's in `tasks.rs`.

use serde_json::{Value, json};

use crate::client::{Server, encode_component};
use crate::model::{self, WikiPage, WikiPageEdit, WikiPageSummary, WikiProposal, WikiProposalStatus, WikiScan, WikiSearchHit, WikiVersion};
use crate::wire_error::{WireError, WireKind};

fn wiki_path(project: &str, rest: &str) -> String {
    format!("/api/experimental/wiki/{}{rest}", encode_component(project))
}

fn page_path(project: &str, slug: &str) -> String {
    wiki_path(project, &format!("/page/{}", encode_component(slug)))
}

fn missing(method: &'static str, path: &str) -> WireError {
    WireError::new(method, path, WireKind::Shape("no wiki page in the answer".to_owned()))
}

impl Server {
    /// `GET /api/experimental/wiki/:projectID/page` (`wiki.page.list`), by title.
    pub async fn wiki_pages(&self, project: &str) -> Result<Vec<WikiPageSummary>, WireError> {
        self.get(&wiki_path(project, "/page")).await.map(|v| model::parse_wiki_pages(&v))
    }

    /// `GET /api/experimental/wiki/:projectID/search` (`wiki.search`), best first.
    pub async fn wiki_search(&self, project: &str, query: &str, limit: u32) -> Result<Vec<WikiSearchHit>, WireError> {
        let path = wiki_path(project, &format!("/search?query={}&limit={}", encode_component(query), limit.clamp(1, 10)));
        self.get(&path).await.map(|v| model::parse_wiki_hits(&v))
    }

    /// `GET /api/experimental/wiki/:projectID/page/:slug` (`wiki.page.get`).
    pub async fn wiki_page(&self, project: &str, slug: &str) -> Result<WikiPage, WireError> {
        let path = page_path(project, slug);
        let v = self.get(&path).await?;
        model::parse_wiki_page(&v).ok_or_else(|| missing("GET", &path))
    }

    /// `POST /api/experimental/wiki/:projectID/page` (`wiki.page.create`); the server makes the
    /// slug from the title when `slug` is empty.
    pub async fn create_wiki_page(&self, project: &str, slug: &str, title: &str, summary: &str, content: &str) -> Result<WikiPage, WireError> {
        let path = wiki_path(project, "/page");
        let mut body = json!({ "title": title, "summary": summary, "content": content });
        if !slug.trim().is_empty() {
            body["slug"] = Value::from(slug.trim());
        }
        let v = self.write("POST", &path, Some(body)).await?;
        model::parse_wiki_page(&v).ok_or_else(|| missing("POST", &path))
    }

    /// `PATCH /api/experimental/wiki/:projectID/page/:slug` (`wiki.page.update`). A stale
    /// `base_version` is a 400 saying the page changed.
    pub async fn update_wiki_page(&self, project: &str, slug: &str, edit: &WikiPageEdit, base_version: u64) -> Result<WikiPage, WireError> {
        let path = page_path(project, slug);
        let mut body = json!({ "baseVersion": base_version });
        if let Some(title) = &edit.title {
            body["title"] = Value::from(title.as_str());
        }
        if let Some(summary) = &edit.summary {
            body["summary"] = Value::from(summary.as_str());
        }
        if let Some(content) = &edit.content {
            body["content"] = Value::from(content.as_str());
        }
        let v = self.write("PATCH", &path, Some(body)).await?;
        model::parse_wiki_page(&v).ok_or_else(|| missing("PATCH", &path))
    }

    /// `DELETE /api/experimental/wiki/:projectID/page/:slug` (`wiki.page.delete`).
    pub async fn delete_wiki_page(&self, project: &str, slug: &str) -> Result<(), WireError> {
        self.write("DELETE", &page_path(project, slug), None).await.map(|_| ())
    }

    /// `GET .../page/:slug/version` (`wiki.version.list`), newest first.
    pub async fn wiki_versions(&self, project: &str, slug: &str) -> Result<Vec<WikiVersion>, WireError> {
        self.get(&format!("{}/version", page_path(project, slug))).await.map(|v| model::parse_wiki_versions(&v))
    }

    /// `GET /api/experimental/wiki/:projectID/deleted` (`wiki.version.deleted`): each deleted
    /// page's last version, most recently deleted first.
    pub async fn wiki_deleted(&self, project: &str) -> Result<Vec<WikiVersion>, WireError> {
        self.get(&wiki_path(project, "/deleted")).await.map(|v| model::parse_wiki_versions(&v))
    }

    /// `POST .../version/:versionID/restore` (`wiki.version.restore`): the version becomes its
    /// page's newest one; a deleted page comes back.
    pub async fn restore_wiki_version(&self, project: &str, version: &str) -> Result<WikiPage, WireError> {
        let path = wiki_path(project, &format!("/version/{}/restore", encode_component(version)));
        let v = self.write("POST", &path, None).await?;
        model::parse_wiki_page(&v).ok_or_else(|| missing("POST", &path))
    }

    /// `GET .../scan` (`wiki.scan.get`): the project's last scan.
    pub async fn wiki_scan(&self, project: &str) -> Result<Option<WikiScan>, WireError> {
        self.get(&wiki_path(project, "/scan")).await.map(|v| model::parse_wiki_scan(&v))
    }

    /// `POST .../scan` (`wiki.scan.start`); a 400 when one is already running.
    pub async fn start_wiki_scan(&self, project: &str) -> Result<Option<WikiScan>, WireError> {
        self.write("POST", &wiki_path(project, "/scan"), None).await.map(|v| model::parse_wiki_scan(&v))
    }

    /// `GET /api/experimental/wiki/:projectID/proposal?status=` (`wiki.proposal.list`), newest first.
    pub async fn wiki_proposals(&self, project: &str, status: WikiProposalStatus) -> Result<Vec<WikiProposal>, WireError> {
        let path = wiki_path(project, &format!("/proposal?status={}", status.key()));
        self.get(&path).await.map(|v| model::parse_wiki_proposals(&v))
    }

    /// `POST .../proposal/:proposalID/accept` (`wiki.proposal.accept`): applies the change of a
    /// pending or rejected proposal; a stale base is a 400.
    pub async fn accept_wiki_proposal(&self, project: &str, proposal: &str) -> Result<Option<WikiProposal>, WireError> {
        let path = wiki_path(project, &format!("/proposal/{}/accept", encode_component(proposal)));
        self.write("POST", &path, None).await.map(|v| model::parse_wiki_proposal(&v))
    }

    /// `POST .../proposal/:proposalID/reject` (`wiki.proposal.reject`).
    pub async fn reject_wiki_proposal(&self, project: &str, proposal: &str, reason: Option<&str>) -> Result<Option<WikiProposal>, WireError> {
        let path = wiki_path(project, &format!("/proposal/{}/reject", encode_component(proposal)));
        let body = reason.map_or_else(|| json!({}), |r| json!({ "reason": r }));
        self.write("POST", &path, Some(body)).await.map(|v| model::parse_wiki_proposal(&v))
    }
}
