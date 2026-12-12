-- Custom SQL migration file, put your code below! --
-- Fill the better-auth columns 0070 added as nullable, for users
-- that existed before sign-in did; 0072 then makes them NOT NULL. Every existing user gets the role
-- "user" (the guard refuses a person with no role); INITIAL_ADMIN_EMAILS are made admin at sign-in.
UPDATE users SET email_verified = false WHERE email_verified IS NULL;
--> statement-breakpoint
UPDATE users SET updated_at = created_at WHERE updated_at IS NULL;
--> statement-breakpoint
INSERT INTO user_roles (user_id, role)
SELECT u.id, 'user' FROM users u
ON CONFLICT DO NOTHING;
