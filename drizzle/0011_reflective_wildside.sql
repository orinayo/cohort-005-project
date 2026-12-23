CREATE TABLE `refunds` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`refund_request_id` integer NOT NULL,
	`amount` integer NOT NULL,
	`status` text DEFAULT 'processing' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`refund_request_id`) REFERENCES `refund_requests`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `refunds_refund_request_id_unique` ON `refunds` (`refund_request_id`);--> statement-breakpoint
ALTER TABLE `coupons` ADD `ended_at` text;--> statement-breakpoint
ALTER TABLE `enrollments` ADD `ended_at` text;--> statement-breakpoint
DELETE FROM `enrollments` WHERE `id` NOT IN (SELECT MIN(`id`) FROM `enrollments` GROUP BY `user_id`, `course_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `enrollments_user_course_unique` ON `enrollments` (`user_id`,`course_id`);--> statement-breakpoint
ALTER TABLE `purchases` ADD `type` text DEFAULT 'individual' NOT NULL;--> statement-breakpoint
UPDATE `purchases` SET `type` = 'team_licence' WHERE EXISTS (SELECT 1 FROM `coupons` WHERE `coupons`.`purchase_id` = `purchases`.`id`);--> statement-breakpoint
ALTER TABLE `refund_requests` ADD `decline_note` text;--> statement-breakpoint
ALTER TABLE `refund_requests` DROP COLUMN `amount_refunded`;