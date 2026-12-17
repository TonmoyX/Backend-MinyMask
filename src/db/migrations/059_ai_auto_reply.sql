-- "AI reply when I'm away": the assistant answers 1:1 chats for people who turned it on, when they aren't using the app.
ALTER TABLE users ADD COLUMN ai_auto_reply boolean NOT NULL DEFAULT false;
-- Off for one chat, while it stays on for the others
ALTER TABLE conversation_participants ADD COLUMN ai_reply_off boolean NOT NULL DEFAULT false;
-- Written by the AI in that person's name; everyone in the chat sees the "AI reply" label. Kept in the archive too,
-- so an investigation never mistakes it for something the person typed.
ALTER TABLE messages ADD COLUMN is_auto_reply boolean NOT NULL DEFAULT false;
ALTER TABLE message_archive ADD COLUMN is_auto_reply boolean NOT NULL DEFAULT false;
CREATE INDEX messages_auto_reply_idx ON messages (sender_id, created_at) WHERE is_auto_reply;
