-- iPhone only: iOS shows a push by itself, without the app, so the server has to follow the phone's Chat settings
-- (which notifications, with or without the text, with or without sound). NULL: Android, or everything on.
ALTER TABLE push_tokens ADD COLUMN prefs jsonb;
