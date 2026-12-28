CREATE TABLE `browser_article` (
	`owner_id` text NOT NULL,
	`id` text NOT NULL,
	`saved` integer NOT NULL,
	`body_key` text,
	`data` text,
	PRIMARY KEY(`owner_id`, `id`),
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `browser_article_body` ON `browser_article` (`owner_id`,`body_key`);--> statement-breakpoint
CREATE TABLE `browser_body` (
	`owner_id` text NOT NULL,
	`key` text NOT NULL,
	`markdown` text NOT NULL,
	`uploaded_at` integer NOT NULL,
	PRIMARY KEY(`owner_id`, `key`),
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `browser_body_upload` ON `browser_body` (`uploaded_at`);--> statement-breakpoint
CREATE TABLE `browser_library` (
	`owner_id` text PRIMARY KEY NOT NULL,
	`version` text NOT NULL,
	`collections` text NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
