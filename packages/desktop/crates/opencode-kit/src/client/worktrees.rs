//! Where a session works on its own copy: a git worktree of a checkout, or the folder of a
//! registered project of several repositories.

use std::time::Duration;

use super::{Server, encode_component};
use crate::wire_error::{WireError, WireKind};

impl Server {
    /// `worktree.create`: a new worktree of `project` from the checkout `from`, on `branch` or
    /// the checkout's current one; returns its directory. The server runs the project's setup
    /// script before it answers (often a dependency install), so this waits up to ten minutes.
    ///
    /// `project` may be a registered project (`rpj_…`) of several repositories: its session gets a
    /// folder of its own, where the agent makes a worktree of each repository it changes, so `from`
    /// and `branch` have no part in it.
    pub async fn create_worktree(&self, project: &str, from: &str, branch: Option<&str>) -> Result<String, WireError> {
        if project.starts_with("rpj_") {
            let path = format!("/api/experimental/registered-project/{}/folder", encode_component(project));
            let v = self.write_within("POST", &path, None, Duration::from_secs(30)).await?;
            return v["data"]["directory"].as_str().map(str::to_owned).ok_or_else(|| WireError::new("POST", &path, WireKind::Shape("no directory in the reply".into())));
        }
        let mut body = serde_json::json!({ "projectID": project, "from": from });
        if let Some(b) = branch {
            body["branch"] = b.into();
        }
        let v = self.write_within("POST", "/api/worktree", Some(body), Duration::from_secs(600)).await?;
        v.get("data").unwrap_or(&v)["directory"].as_str().map(str::to_owned).ok_or_else(|| WireError::new("POST", "/api/worktree", WireKind::Shape("no directory in the reply".into())))
    }
}
