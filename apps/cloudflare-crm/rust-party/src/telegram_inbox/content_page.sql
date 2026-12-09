-- Bounded metadata page first; hydrate only its exact source rows.
, page AS MATERIALIZED (
 SELECT * FROM candidates
 WHERE (?4 IS NULL OR sort_at<CAST(?4 AS INTEGER)
   OR (sort_at=CAST(?4 AS INTEGER) AND sort_id<?5))
 ORDER BY sort_at DESC,sort_id DESC LIMIT ?6
),
telegram_payloads(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version,ciphertext,nonce,key_version,source_key,direction,observed_at,reference_keys,thread_id,parent_draft_id,parent_observation_id,contact_point_id,customer_account_id,actor_identity,correlated_record_id,correlated_ciphertext,correlated_nonce,correlated_key_version) AS (
 SELECT p.*,m.body_ciphertext,m.body_nonce,m.encryption_key_version,
   NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
   NULL,NULL,NULL,NULL
 FROM page p JOIN crm_telegram_messages m ON m.tenant=?1 AND m.message_id=p.record_id
 WHERE p.kind='message'
 UNION ALL
 SELECT p.*,o.body_ciphertext,o.body_nonce,o.encryption_key_version,
   NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
   NULL,NULL,NULL,NULL
 FROM page p JOIN crm_telegram_outbox o ON o.tenant=?1 AND o.outbox_id=p.record_id
 WHERE p.kind='outbox'
),
email_payloads(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version,ciphertext,nonce,key_version,source_key,direction,observed_at,reference_keys,thread_id,parent_draft_id,parent_observation_id,contact_point_id,customer_account_id,actor_identity,correlated_record_id,correlated_ciphertext,correlated_nonce,correlated_key_version) AS (
 SELECT p.*,d.ciphertext,d.nonce,d.key_version,
   NULL,NULL,NULL,NULL,d.thread_id,d.parent_draft_id,d.parent_observation_id,d.contact_point_id,d.customer_account_id,d.actor_identity,
   NULL,NULL,NULL,NULL
 FROM page p JOIN crm_email_current_drafts d ON d.tenant=?1 AND d.account_id=p.account_id AND d.draft_id=p.record_id
 WHERE p.kind='email'
 UNION ALL
 SELECT p.*,e.ciphertext,e.nonce,e.key_version,
   e.source_key,e.direction,CAST(e.observed_at AS TEXT),e.reference_keys,NULL,NULL,NULL,NULL,NULL,NULL,
   NULL,NULL,NULL,NULL
 FROM page p JOIN crm_email_observations e ON e.tenant=?1 AND e.account_id=p.account_id AND e.message_key=p.record_id
 WHERE p.kind='observation'
),
web_chat_payloads(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version,ciphertext,nonce,key_version,source_key,direction,observed_at,reference_keys,thread_id,parent_draft_id,parent_observation_id,contact_point_id,customer_account_id,actor_identity,correlated_record_id,correlated_ciphertext,correlated_nonce,correlated_key_version) AS (
 SELECT p.*,w.body_ciphertext,w.nonce,w.key_version,
   NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
   NULL,NULL,NULL,NULL
 FROM page p JOIN crm_web_chat_events w ON w.tenant=?1 AND w.source_id=p.account_id AND w.entry_id=p.record_id
 WHERE p.kind='web_chat'
 UNION ALL
 SELECT p.*,w.body_ciphertext,w.nonce,w.key_version,
   NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
   NULL,NULL,NULL,NULL
 FROM page p JOIN crm_web_chat_replies w ON w.tenant=?1 AND w.source_id=p.account_id AND w.reply_id=p.record_id
 WHERE p.kind='web_chat_reply'
),
phone_payloads(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version,ciphertext,nonce,key_version,source_key,direction,observed_at,reference_keys,thread_id,parent_draft_id,parent_observation_id,contact_point_id,customer_account_id,actor_identity,correlated_record_id,correlated_ciphertext,correlated_nonce,correlated_key_version) AS (
 SELECT p.*,b.body_ciphertext,b.nonce,b.key_version,
   NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
   NULL,NULL,NULL,NULL
 FROM page p JOIN crm_phone_record_bodies b ON b.tenant=?1 AND b.record_id=p.record_id
 WHERE p.kind='sms'
 UNION ALL
 SELECT p.*,q.body_ciphertext,q.nonce,q.key_version,
   NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
   cr.record_id,cb.body_ciphertext,cb.nonce,cb.key_version
 FROM page p JOIN crm_sms_replies q ON q.tenant=?1 AND q.source_id=p.account_id AND q.reply_id=p.record_id
 LEFT JOIN crm_phone_records cr ON q.tenant=cr.tenant AND q.source_id=cr.source_id AND q.thread_id=cr.thread_id
   AND q.state='confirmed' AND q.provider_message_id=cr.provider_record_id AND cr.direction='outbound' AND cr.channel='sms'
 LEFT JOIN crm_phone_record_bodies cb ON cb.tenant=cr.tenant AND cb.record_id=cr.record_id
 WHERE p.kind='sms_reply'
),
payloads AS (
 SELECT * FROM telegram_payloads
 UNION ALL
 SELECT * FROM email_payloads
 UNION ALL
 SELECT * FROM web_chat_payloads
 UNION ALL
 SELECT * FROM phone_payloads
)
SELECT kind,record_id,account_id,conversation_id,label,party_id,
 CAST(sort_at AS TEXT) AS sort_at,sort_id,version,ciphertext,nonce,key_version,
 source_key,direction,observed_at,reference_keys,thread_id,parent_draft_id,
 parent_observation_id,contact_point_id,customer_account_id,actor_identity,
 correlated_record_id,correlated_ciphertext,correlated_nonce,correlated_key_version
FROM payloads ORDER BY CAST(sort_at AS INTEGER) DESC,sort_id DESC
