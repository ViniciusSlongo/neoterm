CREATE TABLE `review_findings` (
	`review_number` integer NOT NULL,
	`finding_id` text NOT NULL,
	`level` text NOT NULL,
	`angle` text,
	`rule` text,
	`location` text,
	`text` text NOT NULL,
	`evidence` text,
	`suggestion` text,
	`status` text DEFAULT 'open' NOT NULL,
	`first_round` integer NOT NULL,
	`last_round` integer NOT NULL,
	`closed_round` integer,
	`found_at` integer NOT NULL,
	`closed_at` integer,
	PRIMARY KEY(`review_number`, `finding_id`),
	FOREIGN KEY (`review_number`) REFERENCES `reviews`(`number`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `review_findings_found_idx` ON `review_findings` (`found_at`);--> statement-breakpoint
ALTER TABLE `review_rounds` ADD `findings_recorded` integer DEFAULT false NOT NULL;