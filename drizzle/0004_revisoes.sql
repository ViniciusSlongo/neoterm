CREATE TABLE `review_rounds` (
	`review_number` integer NOT NULL,
	`round` integer NOT NULL,
	`expectation_version` integer NOT NULL,
	`commit` text NOT NULL,
	`base` text NOT NULL,
	`request` text NOT NULL,
	`tested` text NOT NULL,
	`conversation_id` text NOT NULL,
	`read_only` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`not_before` integer,
	`prompt_sent` integer DEFAULT false NOT NULL,
	`output` text,
	`correction_asked` integer DEFAULT false NOT NULL,
	`verdict` text,
	`verdict_status` text,
	`blockers` integer,
	`error` text,
	`delivery` text DEFAULT 'none' NOT NULL,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	PRIMARY KEY(`review_number`, `round`),
	FOREIGN KEY (`review_number`) REFERENCES `reviews`(`number`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `review_rounds_status_idx` ON `review_rounds` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `review_rounds_commit_idx` ON `review_rounds` (`commit`,`verdict_status`);--> statement-breakpoint
CREATE UNIQUE INDEX `review_rounds_pending_unique` ON `review_rounds` (`review_number`) WHERE status in ('queued', 'running');--> statement-breakpoint
CREATE TABLE `reviews` (
	`number` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`expectation_number` integer NOT NULL,
	`agent_id` text NOT NULL,
	`agent_slug` text NOT NULL,
	`folder` text NOT NULL,
	`session_id` text NOT NULL,
	`session_started` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`expectation_number`) REFERENCES `expectations`(`number`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_expectation_number_unique` ON `reviews` (`expectation_number`);