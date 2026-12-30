CREATE TABLE `browser_trash` (
	`owner_id` text NOT NULL,
	`id` text NOT NULL,
	`deletion` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`body_key` text NOT NULL,
	`data` text NOT NULL,
	`assignments` text NOT NULL,
	PRIMARY KEY(`owner_id`, `id`),
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `browser_trash_expiry` ON `browser_trash` (`expires_at`);