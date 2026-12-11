CREATE TABLE `ua_state` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `users` ADD `ua_version` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `ua_checked_at` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `ua_status` text;--> statement-breakpoint
ALTER TABLE `users` ADD `ua_restricted_until` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `ua_restriction` text;--> statement-breakpoint
ALTER TABLE `users` ADD `ua_staff` text;--> statement-breakpoint
ALTER TABLE `users` ADD `ua_terms` text;--> statement-breakpoint
ALTER TABLE `users` ADD `ua_token_version` integer;