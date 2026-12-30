CREATE TABLE `browser_reference` (
	`owner_id` text NOT NULL,
	`id` text NOT NULL,
	`trash` integer NOT NULL,
	`body_key` text NOT NULL,
	PRIMARY KEY(`owner_id`, `id`, `trash`, `body_key`),
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `browser_reference_key` ON `browser_reference` (`owner_id`,`body_key`,`trash`);--> statement-breakpoint
CREATE TABLE `browser_sweep` (
	`id` integer PRIMARY KEY NOT NULL,
	`uploaded_at` integer NOT NULL,
	`last_row` integer NOT NULL
);
--> statement-breakpoint
-- 旧库只在显式升级中解析一次。遇到损坏的 JSON 让迁移失败，不能把缺失引用当作可回收。
WITH entries AS (
 SELECT owner_id,id,0 AS trash,body_key,data FROM browser_article WHERE data IS NOT NULL
 UNION ALL SELECT owner_id,id,1,body_key,data FROM browser_trash
), refs AS (
 SELECT owner_id,id,trash,body_key FROM entries
 UNION SELECT e.owner_id,e.id,e.trash,json_extract(m.value,'$.body_key') FROM entries e,json_each(e.data,'$.marks') m
 UNION SELECT e.owner_id,e.id,e.trash,json_extract(q.value,'$.body_key') FROM entries e,json_each(e.data,'$.qa') q
)
INSERT INTO browser_reference SELECT * FROM refs WHERE body_key IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER article_ref_insert AFTER INSERT ON browser_article WHEN new.data IS NOT NULL BEGIN
 INSERT INTO browser_reference SELECT new.owner_id,new.id,0,k FROM (
   SELECT new.body_key AS k
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.marks')
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.qa')
 ) WHERE k IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER article_ref_update AFTER UPDATE OF data,body_key ON browser_article WHEN new.data IS NULL OR json_valid(new.data) BEGIN
 DELETE FROM browser_reference WHERE owner_id=old.owner_id AND id=old.id AND trash=0;
 INSERT INTO browser_reference SELECT new.owner_id,new.id,0,k FROM (
   SELECT new.body_key AS k
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.marks')
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.qa')
 ) WHERE new.data IS NOT NULL AND k IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER article_ref_delete AFTER DELETE ON browser_article BEGIN
 DELETE FROM browser_reference WHERE owner_id=old.owner_id AND id=old.id AND trash=0;
END;
--> statement-breakpoint
CREATE TRIGGER trash_ref_insert AFTER INSERT ON browser_trash BEGIN
 INSERT INTO browser_reference SELECT new.owner_id,new.id,1,k FROM (
   SELECT new.body_key AS k
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.marks')
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.qa')
 ) WHERE k IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER trash_ref_update AFTER UPDATE OF data,body_key ON browser_trash BEGIN
 DELETE FROM browser_reference WHERE owner_id=old.owner_id AND id=old.id AND trash=1;
 INSERT INTO browser_reference SELECT new.owner_id,new.id,1,k FROM (
   SELECT new.body_key AS k
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.marks')
   UNION SELECT json_extract(value,'$.body_key') FROM json_each(new.data,'$.qa')
 ) WHERE k IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER trash_ref_delete AFTER DELETE ON browser_trash BEGIN
 DELETE FROM browser_reference WHERE owner_id=old.owner_id AND id=old.id AND trash=1;
END;
