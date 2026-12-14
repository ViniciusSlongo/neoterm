CREATE TABLE `review_checks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`review_number` integer NOT NULL,
	`round` integer NOT NULL,
	`expectation_version` integer NOT NULL,
	`commit` text NOT NULL,
	`base` text NOT NULL,
	`request` text NOT NULL,
	`tested` text NOT NULL,
	`conversation_id` text NOT NULL,
	`read_only` integer DEFAULT false NOT NULL,
	`command` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`worktree` text,
	`pgid` integer,
	`exit_code` integer,
	`timed_out` integer DEFAULT false NOT NULL,
	`output` text,
	`error` text,
	`delivery` text DEFAULT 'none' NOT NULL,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`review_number`) REFERENCES `reviews`(`number`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `review_checks_status_idx` ON `review_checks` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `review_checks_review_idx` ON `review_checks` (`review_number`);--> statement-breakpoint
CREATE UNIQUE INDEX `review_checks_pending_unique` ON `review_checks` (`review_number`) WHERE status in ('queued', 'running');--> statement-breakpoint
ALTER TABLE `review_findings` ADD `check_id` integer REFERENCES review_checks(id) ON DELETE cascade;