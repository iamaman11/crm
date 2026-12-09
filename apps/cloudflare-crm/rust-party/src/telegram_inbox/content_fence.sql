SELECT sort_id,version FROM candidates
WHERE sort_id IN (SELECT value FROM json_each(?4))
