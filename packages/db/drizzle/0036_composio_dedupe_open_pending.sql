-- Before the unique index on open reconcile flows (0037): keep only the newest open flow of each user and
-- toolkit, as a begin would have. Concurrent begins could leave more than one.
DELETE FROM composio_connect_states s
WHERE s.state_hash IS NULL
  AND s.used_at IS NULL
  AND EXISTS (
    SELECT 1 FROM composio_connect_states newer
    WHERE newer.user_id = s.user_id
      AND newer.toolkit = s.toolkit
      AND newer.state_hash IS NULL
      AND newer.used_at IS NULL
      AND (newer.created_at, newer.id) > (s.created_at, s.id)
  );
