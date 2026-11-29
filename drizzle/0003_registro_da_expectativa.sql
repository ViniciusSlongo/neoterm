CREATE TABLE `expectation_versions` (
	`expectation_number` integer NOT NULL,
	`version` integer NOT NULL,
	`text` text NOT NULL,
	`items` text NOT NULL,
	`change_what` text,
	`change_why` text,
	`change_by` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`expectation_number`, `version`),
	FOREIGN KEY (`expectation_number`) REFERENCES `expectations`(`number`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `expectations` (
	`number` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text NOT NULL,
	`folder` text NOT NULL,
	`agent_id` text NOT NULL,
	`agent_slug` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `expectations_folder_idx` ON `expectations` (`folder`,`created_at`);