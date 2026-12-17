-- AI limits card in the admin panel: per model and day, how much was used and what the provider said is left.
-- Counts only: no people, no text.
CREATE TABLE ai_model_usage (
  day         date NOT NULL,                  -- UTC, the day the providers count by
  model       text NOT NULL,
  requests    int NOT NULL DEFAULT 0,
  refused     int NOT NULL DEFAULT 0,         -- turned away by the provider: over the limit
  neurons     numeric(12,2) NOT NULL DEFAULT 0, -- Cloudflare's unit; its daily allowance is shared by all models
  day_limit   int,                            -- Groq: requests a day, as reported with the last answer
  remaining   int,                            -- Groq: requests left at seen_at
  seen_at     timestamptz,
  refused_at  timestamptz,
  PRIMARY KEY (day, model)
);

-- Supabase: without this its public REST API could read the table. The API itself connects as the owner, so it is unaffected.
ALTER TABLE ai_model_usage ENABLE ROW LEVEL SECURITY;
