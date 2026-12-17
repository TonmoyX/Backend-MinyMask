-- ═══════════════════════════════════════════════════════════════
-- Anonymous comments on ANY post (until now only an anonymous post's own author could reply anonymously).
-- PRIVACY: same protection as anonymous posts.
--   • The comment row has author_id NULL; the CHECK makes it impossible to attach an author to it.
--   • The only link to the writer is encrypted, in anonymous_comment_links (identity.service.ts only).
--   • A reply to an anonymous comment is notified through anon_notifications, keyed by the COMMENT. No recipient is
--     stored; the signed-in user proves ownership with HMAC at read time.
-- ═══════════════════════════════════════════════════════════════
ALTER TABLE comments ADD COLUMN is_anonymous boolean NOT NULL DEFAULT false;
ALTER TABLE comments DROP CONSTRAINT comments_author_or_anon_op;
ALTER TABLE comments ADD CONSTRAINT comments_author_or_anon CHECK (
  (author_id IS NOT NULL AND NOT as_post_author AND NOT is_anonymous)
  OR (author_id IS NULL AND as_post_author <> is_anonymous)
);
CREATE INDEX comments_anonymous_idx ON comments (created_at DESC) WHERE is_anonymous;

-- SECURE / RESTRICTED — only identity.service.ts touches this table.
CREATE TABLE anonymous_comment_links (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  comment_id          uuid NOT NULL UNIQUE REFERENCES comments(id) ON DELETE CASCADE,
  encrypted_user_id   text NOT NULL,                    -- iv:authTag:ciphertext (hex)
  hmac_key            text NOT NULL,                    -- HMAC-SHA256('comment:' + commentId + userId)
  encryption_version  integer NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Supabase: without this its public REST API could read the table. The API itself connects as the owner, so it is unaffected.
ALTER TABLE anonymous_comment_links ENABLE ROW LEVEL SECURITY;

-- Set = the alert is for the hidden writer of this comment (not for the post's author)
ALTER TABLE anon_notifications ADD COLUMN for_comment_id uuid REFERENCES comments(id) ON DELETE CASCADE;
CREATE INDEX anon_notifications_for_comment_idx ON anon_notifications (for_comment_id) WHERE for_comment_id IS NOT NULL;
