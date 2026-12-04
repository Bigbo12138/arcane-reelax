CREATE TABLE IF NOT EXISTS "guild_trophies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" uuid NOT NULL,
	"tournament_id" uuid,
	"trophy_id" varchar(64) NOT NULL,
	"awarded_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "guild_activities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" uuid NOT NULL,
	"type" varchar(48) NOT NULL,
	"actor_player_id" uuid,
	"target_player_id" uuid,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "guild_trophies" ADD CONSTRAINT "guild_trophies_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "guilds"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "guild_trophies" ADD CONSTRAINT "guild_trophies_trophy_id_tournament_trophies_id_fk" FOREIGN KEY ("trophy_id") REFERENCES "tournament_trophies"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "guild_activities" ADD CONSTRAINT "guild_activities_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "guilds"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "guild_trophies_guild_idx" ON "guild_trophies" ("guild_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "guild_activities_guild_idx" ON "guild_activities" ("guild_id");--> statement-breakpoint
ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "group_configs" jsonb;--> statement-breakpoint
ALTER TABLE "tournament_catch_events" ADD COLUMN IF NOT EXISTS "group_id" varchar(32);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tournament_catch_guild_group_idx" ON "tournament_catch_events" ("tournament_id", "guild_id", "group_id", "player_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tournament_catch_group_player_idx" ON "tournament_catch_events" ("tournament_id", "group_id", "player_id");--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "bonus_score" integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "gold_reward" bigint NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "relic_reward" integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "treasury_gold_reward" bigint NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "trophy_type" varchar(32);--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "reward_details" jsonb;--> statement-breakpoint
ALTER TABLE "guild_trophies" ADD COLUMN IF NOT EXISTS "group_id" varchar(32);
