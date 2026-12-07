ALTER TABLE charges
  ADD COLUMN IF NOT EXISTS assignment_location text,
  ADD COLUMN IF NOT EXISTS transaction_session_id text,
  ADD COLUMN IF NOT EXISTS session_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS session_ended_at timestamptz;

UPDATE charges c
   SET assignment_location = trim(concat_ws(' → ', NULLIF(s.origin_region, ''), NULLIF(s.destination, '')))
  FROM shipments s
 WHERE s.organization_id = c.organization_id
   AND s.id = c.shipment_id
   AND c.assignment_location IS NULL;

UPDATE charges
   SET transaction_session_id = gen_random_uuid()::text
 WHERE status = 'assigned'
   AND assignment_notified_at IS NOT NULL
   AND transaction_session_id IS NULL;
