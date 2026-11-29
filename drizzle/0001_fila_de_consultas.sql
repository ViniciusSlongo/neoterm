CREATE TABLE `consults` (
	`id` text PRIMARY KEY NOT NULL,
	`from_agent_id` text NOT NULL,
	`from_slug` text NOT NULL,
	`to_agent_id` text NOT NULL,
	`to_slug` text NOT NULL,
	`conversation_id` text NOT NULL,
	`read_only` integer DEFAULT false NOT NULL,
	`question` text NOT NULL,
	`question_hash` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`awaiting` integer DEFAULT false NOT NULL,
	`delivery` text DEFAULT 'none' NOT NULL,
	`answer` text,
	`error` text,
	`not_before` integer,
	`question_message_id` text,
	`run_id` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`from_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`to_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `consults_target_idx` ON `consults` (`to_agent_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `consults_asker_idx` ON `consults` (`from_agent_id`,`status`);--> statement-breakpoint
CREATE INDEX `consults_delivery_idx` ON `consults` (`delivery`);--> statement-breakpoint
CREATE UNIQUE INDEX `consults_pending_unique` ON `consults` (`from_agent_id`,`to_agent_id`,`conversation_id`,`question_hash`) WHERE status in ('queued', 'running');