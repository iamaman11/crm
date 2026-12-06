//! Generated binary Connect adapter for the Knowledge owner.
use super::*;
use crate::knowledge as owner;
use crm_knowledge::{Action, Content, Revision, Status};
use proto::crm::knowledge::v2 as wire;

fn instant(value: i64) -> Timestamp {
    Timestamp {
        seconds: value / 1000,
        nanos: ((value % 1000) * 1_000_000) as i32,
        ..Default::default()
    }
}
fn content(input: Option<&wire::ArticleContent>) -> std::result::Result<Content, ConnectError> {
    let v = input.ok_or_else(|| ConnectError::invalid_argument("KNOWLEDGE_CONTENT_REQUIRED"))?;
    let expires_at = v
        .expires_at
        .as_option()
        .map(|ts| {
            crm_core_contracts::UtcInstant::from_proto_parts(ts.seconds, ts.nanos)
                .map(|i| i.unix_nanos() / 1_000_000)
                .map_err(|_| ConnectError::invalid_argument("KNOWLEDGE_EXPIRY_INVALID"))
        })
        .transpose()?;
    Ok(Content {
        title: v.title.clone(),
        summary: v.summary.clone(),
        body: v.body.clone(),
        category: v.category.clone(),
        tags: v.tags.clone(),
        source: v.source.clone(),
        expires_at,
    })
}
fn convert(r: Revision) -> wire::ArticleRevision {
    use wire::ArticleRevisionStatus as S;
    let status = match r.status {
        Status::Draft => S::ARTICLE_REVISION_STATUS_DRAFT,
        Status::InReview => S::ARTICLE_REVISION_STATUS_IN_REVIEW,
        Status::Published => S::ARTICLE_REVISION_STATUS_PUBLISHED,
        Status::Retired => S::ARTICLE_REVISION_STATUS_RETIRED,
    };
    wire::ArticleRevision {
        article_id: r.article_id,
        revision_id: r.revision_id,
        locale: r.locale,
        revision_number: r.revision_number,
        version: r.version,
        status: status.into(),
        content: Some(wire::ArticleContent {
            title: r.content.title,
            summary: r.content.summary,
            body: r.content.body,
            category: r.content.category,
            tags: r.content.tags,
            source: r.content.source,
            expires_at: r.content.expires_at.map(instant).into(),
            ..Default::default()
        })
        .into(),
        author_identity: r.author_identity,
        reviewer_identity: r.reviewer_identity,
        review_reason: r.review_reason,
        created_at: Some(instant(r.created_at)).into(),
        published_at: r.published_at.map(instant).into(),
        retired_at: r.retired_at.map(instant).into(),
        ..Default::default()
    }
}
fn status(
    input: buffa::EnumValue<wire::ArticleRevisionStatus>,
) -> std::result::Result<Option<Status>, ConnectError> {
    use wire::ArticleRevisionStatus as S;
    match input {
        buffa::EnumValue::Known(S::ARTICLE_REVISION_STATUS_UNSPECIFIED) => Ok(None),
        buffa::EnumValue::Known(S::ARTICLE_REVISION_STATUS_DRAFT) => Ok(Some(Status::Draft)),
        buffa::EnumValue::Known(S::ARTICLE_REVISION_STATUS_IN_REVIEW) => Ok(Some(Status::InReview)),
        buffa::EnumValue::Known(S::ARTICLE_REVISION_STATUS_PUBLISHED) => {
            Ok(Some(Status::Published))
        }
        buffa::EnumValue::Known(S::ARTICLE_REVISION_STATUS_RETIRED) => Ok(Some(Status::Retired)),
        _ => Err(ConnectError::invalid_argument("KNOWLEDGE_STATUS_INVALID")),
    }
}
fn saved(value: owner::Saved, trace: &str) -> (wire::ArticleRevision, core_v2::MutationReceipt) {
    let receipt = core_v2::MutationReceipt {
        request_id: trace.into(),
        resource_version: value.revision.version,
        replayed: value.replayed,
        original_request_id: value.original_request_id,
        ..Default::default()
    };
    (convert(value.revision), receipt)
}
fn page(rows: Vec<Revision>, size: u32) -> (Vec<wire::ArticleRevision>, core_v2::PageInfo) {
    let mut rows = rows;
    let next = if rows.len() > size as usize {
        rows.truncate(size as usize);
        rows.last()
            .map(|r| r.revision_id.clone())
            .unwrap_or_default()
    } else {
        String::new()
    };
    (
        rows.into_iter().map(convert).collect(),
        core_v2::PageInfo {
            next_page_token: next,
            ..Default::default()
        },
    )
}
impl KnowledgeV2Service {
    fn knowledge_db(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
}
impl wire::KnowledgeService for KnowledgeV2Service {
    #[worker::send]
    async fn create_article_revision(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateArticleRevisionRequest>,
    ) -> ServiceResult<wire::CreateArticleRevisionResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let row = owner::Create {
            article: input.article_id,
            revision: input.revision_id,
            locale: input.locale,
            previous: input.expected_previous_revision,
            content: content(input.content.as_option())?,
        };
        let (revision, receipt) = saved(
            owner::create(
                &self.knowledge_db()?,
                &self.actor,
                row,
                &key,
                &self.request_id,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::CreateArticleRevisionResponse {
            revision: Some(revision).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn update_article_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::UpdateArticleDraftRequest>,
    ) -> ServiceResult<wire::UpdateArticleDraftResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let row = owner::Change {
            article: &input.article_id,
            revision: &input.revision_id,
            locale: &input.locale,
            expected: expected.ok_or_else(|| ConnectError::invalid_argument("version required"))?,
            action: Action::Edit(content(input.content.as_option())?),
        };
        let (revision, receipt) = saved(
            owner::change(
                &self.knowledge_db()?,
                &self.actor,
                row,
                &key,
                &self.request_id,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::UpdateArticleDraftResponse {
            revision: Some(revision).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn submit_article_review(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SubmitArticleReviewRequest>,
    ) -> ServiceResult<wire::SubmitArticleReviewResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let row = owner::Change {
            article: &input.article_id,
            revision: &input.revision_id,
            locale: &input.locale,
            expected: expected.ok_or_else(|| ConnectError::invalid_argument("version required"))?,
            action: Action::Submit,
        };
        let (revision, receipt) = saved(
            owner::change(
                &self.knowledge_db()?,
                &self.actor,
                row,
                &key,
                &self.request_id,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::SubmitArticleReviewResponse {
            revision: Some(revision).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn reject_article_review(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RejectArticleReviewRequest>,
    ) -> ServiceResult<wire::RejectArticleReviewResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let row = owner::Change {
            article: &input.article_id,
            revision: &input.revision_id,
            locale: &input.locale,
            expected: expected.ok_or_else(|| ConnectError::invalid_argument("version required"))?,
            action: Action::Reject(input.reason),
        };
        let (revision, receipt) = saved(
            owner::change(
                &self.knowledge_db()?,
                &self.actor,
                row,
                &key,
                &self.request_id,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::RejectArticleReviewResponse {
            revision: Some(revision).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn publish_article_revision(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishArticleRevisionRequest>,
    ) -> ServiceResult<wire::PublishArticleRevisionResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let row = owner::Change {
            article: &input.article_id,
            revision: &input.revision_id,
            locale: &input.locale,
            expected: expected.ok_or_else(|| ConnectError::invalid_argument("version required"))?,
            action: Action::Publish,
        };
        let (revision, receipt) = saved(
            owner::change(
                &self.knowledge_db()?,
                &self.actor,
                row,
                &key,
                &self.request_id,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::PublishArticleRevisionResponse {
            revision: Some(revision).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn retire_article_revision(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RetireArticleRevisionRequest>,
    ) -> ServiceResult<wire::RetireArticleRevisionResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let row = owner::Change {
            article: &input.article_id,
            revision: &input.revision_id,
            locale: &input.locale,
            expected: expected.ok_or_else(|| ConnectError::invalid_argument("version required"))?,
            action: Action::Retire,
        };
        let (revision, receipt) = saved(
            owner::change(
                &self.knowledge_db()?,
                &self.actor,
                row,
                &key,
                &self.request_id,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::RetireArticleRevisionResponse {
            revision: Some(revision).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_article_revision(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetArticleRevisionRequest>,
    ) -> ServiceResult<wire::GetArticleRevisionResponse> {
        let input = req.to_owned_message();
        let db = self.knowledge_db()?;
        let revision = owner::get(
            &db,
            &self.actor,
            &input.article_id,
            &input.locale,
            input.revision_id.as_deref(),
        )
        .await?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&db, &self.actor, &revision, key)
                .await?
                .map(|(version, original)| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: version,
                    original_request_id: original,
                    ..Default::default()
                }),
            None => None,
        };
        RpcResponse::ok(wire::GetArticleRevisionResponse {
            revision: Some(convert(revision)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_article_revisions(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListArticleRevisionsRequest>,
    ) -> ServiceResult<wire::ListArticleRevisionsResponse> {
        let input = req.to_owned_message();
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size
        };
        let rows = owner::list(
            &self.knowledge_db()?,
            &self.actor,
            owner::Filter {
                article: &input.article_id,
                locale: &input.locale,
                category: &input.category,
                tag: &input.tag,
                status: status(input.status)?,
                history: input.include_history,
                search: None,
                request_id: &self.request_id,
                after: &input.page.page_token,
                size,
            },
        )
        .await?;
        let (revisions, page_info) = page(rows, size);
        RpcResponse::ok(wire::ListArticleRevisionsResponse {
            revisions,
            page_info: Some(page_info).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn search_articles(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SearchArticlesRequest>,
    ) -> ServiceResult<wire::SearchArticlesResponse> {
        let input = req.to_owned_message();
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size
        };
        let rows = owner::list(
            &self.knowledge_db()?,
            &self.actor,
            owner::Filter {
                article: "",
                locale: &input.locale,
                category: &input.category,
                tag: &input.tag,
                status: None,
                history: false,
                search: Some(&input.query),
                request_id: &self.request_id,
                after: &input.page.page_token,
                size,
            },
        )
        .await?;
        let (revisions, page_info) = page(rows, size);
        RpcResponse::ok(wire::SearchArticlesResponse {
            revisions,
            page_info: Some(page_info).into(),
            ..Default::default()
        })
    }
}
