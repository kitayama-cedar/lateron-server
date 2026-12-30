CREATE TABLE `browser_change` (
	`owner_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`version` text NOT NULL,
	`entry` text,
	`collections` integer NOT NULL,
	PRIMARY KEY(`owner_id`, `sequence`),
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `browser_change_version` ON `browser_change` (`owner_id`,`version`);--> statement-breakpoint
CREATE TABLE `browser_reading` (
	`owner_id` text NOT NULL,
	`id` text NOT NULL,
	`state` text NOT NULL,
	`base_bytes` integer NOT NULL,
	PRIMARY KEY(`owner_id`, `id`),
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `browser_stats` (
	`owner_id` text NOT NULL,
	`id` text NOT NULL,
	`body_key` text,
	`saved_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`kind` text NOT NULL,
	`is_read` integer NOT NULL,
	`archived` integer NOT NULL,
	`starred` integer NOT NULL,
	`highlights` integer NOT NULL,
	`notes` integer NOT NULL,
	PRIMARY KEY(`owner_id`, `id`),
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `browser_stats_id` ON `browser_stats` (`id`,`owner_id`);
--> statement-breakpoint
-- 回填与后续触发器使用同一投影。正文大小仍实时关联，保留缺失正文语义。
CREATE VIEW browser_stats_source AS SELECT owner_id,id,body_key,
 coalesce(json_extract(data,'$.entry.saved_at'),saved) saved_at,
 coalesce(json_extract(data,'$.entry.updated_at'),json_extract(data,'$.entry.saved_at'),saved) updated_at,
 coalesce(json_extract(data,'$.entry.kind'),'other') kind,
 coalesce(json_extract(data,'$.entry.is_read'),0) is_read,
 coalesce(json_extract(data,'$.entry.is_archived'),0) archived,
 coalesce(json_extract(data,'$.entry.is_starred'),0) starred,
 (select count(*) from json_each(data,'$.marks') m where json_extract(m.value,'$.has_highlight')=1) highlights,
 (coalesce(length(trim(json_extract(data,'$.note.body'))),0)>0) notes
 FROM browser_article WHERE data IS NOT NULL AND json_valid(data);
--> statement-breakpoint
INSERT INTO browser_stats SELECT * FROM browser_stats_source;
--> statement-breakpoint
CREATE TRIGGER article_stats_insert AFTER INSERT ON browser_article WHEN new.data IS NOT NULL BEGIN
 INSERT INTO browser_stats SELECT * FROM browser_stats_source WHERE owner_id=new.owner_id AND id=new.id;
END;
--> statement-breakpoint
CREATE TRIGGER article_stats_update AFTER UPDATE OF data,body_key,saved ON browser_article BEGIN
 DELETE FROM browser_reading WHERE owner_id=old.owner_id AND id=old.id;
 DELETE FROM browser_stats WHERE owner_id=old.owner_id AND id=old.id;
 INSERT INTO browser_stats SELECT * FROM browser_stats_source WHERE owner_id=new.owner_id AND id=new.id;
END;
--> statement-breakpoint
CREATE TRIGGER article_stats_delete AFTER DELETE ON browser_article BEGIN
 DELETE FROM browser_reading WHERE owner_id=old.owner_id AND id=old.id;
 DELETE FROM browser_stats WHERE owner_id=old.owner_id AND id=old.id;
END;
