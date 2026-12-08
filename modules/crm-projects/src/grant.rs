//! Customer access is an explicit, revocable grant and a limited projection.
use crate::project::{Project, ProjectKind, ProjectStatus};
use crate::{DomainResult, identity, instant, next_version, valid_id};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub id: String,
    pub project_id: String,
    pub version: i64,
    pub subject: String,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CustomerMilestone {
    pub title: String,
    pub deadline: Option<i64>,
    pub completed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CustomerProject {
    pub id: String,
    pub title: String,
    pub status: ProjectStatus,
    pub deadline: Option<i64>,
    pub milestones: Vec<CustomerMilestone>,
}

fn visible(project: &Project) -> bool {
    project.kind != ProjectKind::InternalOperations
        && project.details.customer_visible
        && project.status != ProjectStatus::Cancelled
}

impl Grant {
    pub fn issue(
        id: String,
        project: &Project,
        subject: String,
        expires_at: i64,
        now: i64,
    ) -> DomainResult<Self> {
        if !valid_id(&id)
            || !identity(&subject)
            || !instant(now)
            || !instant(expires_at)
            || expires_at <= now
            || !visible(project)
        {
            return Err("PROJECTS_GRANT_INVALID");
        }
        Ok(Self {
            id,
            project_id: project.id.clone(),
            version: 1,
            subject,
            expires_at,
            revoked_at: None,
        })
    }

    pub fn revoke(&self, now: i64) -> DomainResult<Self> {
        if !instant(now) || self.revoked_at.is_some() {
            return Err("PROJECTS_GRANT_REVOKE_INVALID");
        }
        let mut next = self.clone();
        next.version = next_version(self.version)?;
        next.revoked_at = Some(now);
        Ok(next)
    }

    // Only the persistence owner supplies the current grant and current
    // project from the grant's tenant, and the authenticated subject.
    pub fn project(
        &self,
        project: &Project,
        signed_subject: &str,
        now: i64,
    ) -> DomainResult<CustomerProject> {
        if !instant(now)
            || !identity(signed_subject)
            || self.subject != signed_subject
            || self.revoked_at.is_some()
            || now >= self.expires_at
            || self.project_id != project.id
            || !visible(project)
        {
            return Err("PROJECTS_CUSTOMER_NOT_FOUND");
        }
        Ok(CustomerProject {
            id: project.id.clone(),
            title: project.details.title.clone(),
            status: project.status,
            deadline: project.details.deadline,
            milestones: project
                .milestones
                .iter()
                .filter(|m| m.customer_visible)
                .map(|m| CustomerMilestone {
                    title: m.title.clone(),
                    deadline: m.deadline,
                    completed: m.completed_at.is_some(),
                })
                .collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Owner;
    use crate::project::{Milestone, ProjectDetails};

    #[test]
    fn customer_visibility_revocation_and_expiry() {
        let mut p = Project::create(
            "p".into(),
            "a".into(),
            ProjectKind::CustomerDelivery,
            ProjectDetails {
                title: "Public".into(),
                description: "Internal".into(),
                owner: Owner::Team("team".into()),
                deadline: None,
                customer_visible: true,
            },
            1,
        )
        .unwrap();
        for (id, customer_visible) in [("public", true), ("private", false)] {
            p.milestones.push(Milestone {
                id: id.into(),
                workstream_id: "s".into(),
                title: id.into(),
                owner: Owner::Team("team".into()),
                deadline: None,
                dependencies: Vec::new(),
                checklist: Vec::new(),
                completed_at: None,
                customer_visible,
            });
        }
        let grant = Grant::issue("g".into(), &p, "customer@example.test".into(), 10, 1).unwrap();
        let public = grant.project(&p, "customer@example.test", 9).unwrap();
        assert_eq!(public.milestones.len(), 1);
        assert_eq!(public.milestones[0].title, "public");
        assert!(grant.project(&p, "other@example.test", 9).is_err());
        assert!(grant.project(&p, "customer@example.test", 10).is_err());
        assert!(
            grant
                .revoke(3)
                .unwrap()
                .project(&p, "customer@example.test", 4)
                .is_err()
        );
        p.details.customer_visible = false;
        assert!(grant.project(&p, "customer@example.test", 5).is_err());
    }
}
