ALTER TABLE `followups` ADD `kind` text DEFAULT 'agent' NOT NULL;--> statement-breakpoint
ALTER TABLE `followups` ADD `read_only` integer DEFAULT false NOT NULL;