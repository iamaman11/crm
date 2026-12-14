-- Each channel stays below Workerd's five-term compound SELECT limit.
WITH telegram_candidates(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version) AS (
SELECT 'message' AS kind,m.message_id AS record_id,c.account_id,c.conversation_id,
COALESCE(NULLIF(c.peer_display_name,''),NULLIF(c.peer_username,''),CAST(c.peer_user_id AS TEXT)) AS label,
c.party_id,m.occurred_at AS sort_at,'message:'||m.message_id AS sort_id,CAST(m.version AS TEXT) AS version
FROM crm_telegram_messages m JOIN crm_telegram_conversations c
ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id
WHERE m.tenant=?1 AND m.state<>'tombstoned' AND m.body_ciphertext IS NOT NULL
AND (?3 IS NULL OR c.party_id=?3) AND EXISTS(SELECT 1 FROM crm_telegram_account_readers r
WHERE r.tenant=c.tenant AND r.account_id=c.account_id AND r.identity=?2)
UNION ALL
SELECT 'outbox',o.outbox_id,o.account_id,o.conversation_id,
COALESCE(NULLIF(c.peer_display_name,''),NULLIF(c.peer_username,''),CAST(c.peer_user_id AS TEXT)),
c.party_id,o.created_at,'outbox:'||o.outbox_id,CAST(o.version AS TEXT)
FROM crm_telegram_outbox o JOIN crm_telegram_conversations c
ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id AND c.account_id=o.account_id
WHERE o.tenant=?1 AND (?3 IS NULL OR c.party_id=?3)
AND EXISTS(SELECT 1 FROM crm_telegram_account_readers r
WHERE r.tenant=c.tenant AND r.account_id=c.account_id AND r.identity=?2)
AND NOT EXISTS(SELECT 1 FROM crm_telegram_messages m WHERE m.tenant=o.tenant
AND m.conversation_id=o.conversation_id AND m.provider_message_id=o.provider_message_id
AND m.direction='outbound' AND o.state='accepted_by_telegram')
),
email_candidates(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version) AS (
SELECT 'email',d.draft_id,d.account_id,NULL,a.address,d.party_id,d.created_at,
'email:'||d.draft_id,CAST(d.version AS TEXT)
FROM crm_email_current_drafts d JOIN crm_email_accounts a ON a.tenant=d.tenant AND a.account_id=d.account_id
WHERE d.tenant=?1 AND (?3 IS NULL OR d.party_id=?3)
AND EXISTS(SELECT 1 FROM crm_email_account_access x
WHERE x.tenant=d.tenant AND x.account_id=d.account_id AND x.identity=?2)
UNION ALL
SELECT 'observation',e.message_key,e.account_id,NULL,a.address,NULL,e.occurred_at,
'observation:'||e.message_key,'1'
FROM crm_email_observations e JOIN crm_email_accounts a ON a.tenant=e.tenant AND a.account_id=e.account_id
WHERE e.tenant=?1 AND ?3 IS NULL AND EXISTS(SELECT 1 FROM crm_email_account_access x
WHERE x.tenant=e.tenant AND x.account_id=e.account_id AND x.identity=?2)
),
web_chat_candidates(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version) AS (
SELECT 'web_chat',w.entry_id,w.source_id,w.thread_id,s.label,l.party_id,w.occurred_at,
'web_chat:'||w.entry_id,CAST(t.version AS TEXT)
FROM crm_web_chat_events w JOIN crm_web_chat_sources s ON s.tenant=w.tenant AND s.source_id=w.source_id
JOIN crm_web_chat_source_readers a ON a.tenant=w.tenant AND a.source_id=w.source_id AND a.identity=?2
JOIN crm_web_chat_threads t ON t.tenant=w.tenant AND t.thread_id=w.thread_id
LEFT JOIN crm_web_chat_participant_links l ON l.tenant=w.tenant AND l.source_id=w.source_id
AND ((t.group_conversation=0 AND l.participant_source_id=t.participant_source_id)
 OR (t.group_conversation=1 AND w.kind='visitor' AND l.participant_source_id=w.participant_source_id))
WHERE w.tenant=?1 AND (?3 IS NULL OR l.party_id=?3) AND w.body_ciphertext IS NOT NULL
UNION ALL
SELECT 'web_chat_reply',w.reply_id,w.source_id,w.thread_id,s.label,l.party_id,w.queued_at,
'web_chat_reply:'||w.reply_id,CAST(w.version AS TEXT)||':'||CAST(t.version AS TEXT)
FROM crm_web_chat_replies w JOIN crm_web_chat_sources s ON s.tenant=w.tenant AND s.source_id=w.source_id
JOIN crm_web_chat_source_readers a ON a.tenant=w.tenant AND a.source_id=w.source_id AND a.identity=?2
JOIN crm_web_chat_threads t ON t.tenant=w.tenant AND t.thread_id=w.thread_id
LEFT JOIN crm_web_chat_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
AND l.participant_source_id=COALESCE(w.participant_source_id,t.participant_source_id)
WHERE w.tenant=?1 AND (?3 IS NULL OR l.party_id=?3)
),
phone_candidates(kind,record_id,account_id,conversation_id,label,party_id,sort_at,sort_id,version) AS (
SELECT 'sms',r.record_id,r.source_id,r.thread_id,s.label,l.party_id,r.occurred_at,
'sms:'||r.record_id,CAST(t.version AS TEXT)
FROM crm_phone_records r JOIN crm_phone_record_bodies b ON b.tenant=r.tenant AND b.record_id=r.record_id
JOIN crm_phone_threads t ON t.tenant=r.tenant AND t.thread_id=r.thread_id
JOIN crm_phone_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id
JOIN crm_phone_source_readers a ON a.tenant=r.tenant AND a.source_id=r.source_id AND a.identity=?2
LEFT JOIN crm_phone_participant_links l ON l.tenant=r.tenant AND l.source_id=r.source_id
AND ((t.group_conversation=0 AND l.participant_source_id=t.participant_source_id)
 OR (t.group_conversation=1 AND l.participant_source_id=r.participant_source_id))
WHERE r.tenant=?1 AND r.channel='sms' AND (?3 IS NULL OR l.party_id=?3)
AND NOT EXISTS(SELECT 1 FROM crm_sms_replies q WHERE q.tenant=r.tenant AND q.source_id=r.source_id
AND q.thread_id=r.thread_id AND q.state='confirmed' AND q.provider_message_id=r.provider_record_id AND r.direction='outbound')
UNION ALL
SELECT 'sms_reply',q.reply_id,q.source_id,q.thread_id,s.label,l.party_id,q.queued_at,
'sms_reply:'||q.reply_id,CAST(t.version AS TEXT)
FROM crm_sms_replies q JOIN crm_phone_threads t ON t.tenant=q.tenant AND t.thread_id=q.thread_id
JOIN crm_phone_sources s ON s.tenant=q.tenant AND s.source_id=q.source_id
JOIN crm_phone_source_readers a ON a.tenant=q.tenant AND a.source_id=q.source_id AND a.identity=?2
LEFT JOIN crm_phone_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
AND l.participant_source_id=COALESCE(q.participant_source_id,t.participant_source_id)
WHERE q.tenant=?1 AND a.identity NOT LIKE 'service:%' AND (?3 IS NULL OR l.party_id=?3)
),
candidates AS (
 SELECT * FROM telegram_candidates
 UNION ALL
 SELECT * FROM email_candidates
 UNION ALL
 SELECT * FROM web_chat_candidates
 UNION ALL
 SELECT * FROM phone_candidates
)
