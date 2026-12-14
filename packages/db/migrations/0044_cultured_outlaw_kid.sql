ALTER TABLE "user" ADD COLUMN "profile" json DEFAULT '{"about":null,"profileLinks":[]}'::json NOT NULL;--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "about";