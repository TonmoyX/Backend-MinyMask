-- AI assistant: pictures the AI makes, and web search.
-- Pictures made per person per day (their own limit, on top of the daily AI requests).
ALTER TABLE ai_usage ADD COLUMN images int NOT NULL DEFAULT 0;
-- Web pages a reply was based on: [{title, url}]. Pictures the AI made go in the existing ai_messages.images.
ALTER TABLE ai_messages ADD COLUMN sources jsonb NOT NULL DEFAULT '[]';
