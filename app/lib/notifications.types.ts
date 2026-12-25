export type NotificationCategory =
  | "lesson_discussions"
  | "refunds"
  | "account_course_status"
  | "team_licence_activity"
  | "student_questions"
  | "course_enrolments"
  | "admin_operations";

export type NotificationSeverity = "critical" | "normal";

export interface NotificationCategoryMeta {
  key: NotificationCategory;
  label: string;
  shortLabel: string;
  severity: NotificationSeverity;
  description: string;
  roles: ("student" | "instructor" | "admin" | "team_manager")[];
}

export const NOTIFICATION_CATEGORIES: Record<
  NotificationCategory,
  NotificationCategoryMeta
> = {
  lesson_discussions: {
    key: "lesson_discussions",
    label: "Lesson Discussions",
    shortLabel: "Discussions",
    severity: "normal",
    description: "Replies to comments you started on a lesson.",
    roles: ["student", "instructor"],
  },
  refunds: {
    key: "refunds",
    label: "Refunds",
    shortLabel: "Refunds",
    severity: "critical",
    description: "Updates on your Refund Requests and Refunds.",
    roles: ["student", "instructor", "admin", "team_manager"],
  },
  account_course_status: {
    key: "account_course_status",
    label: "Account & Course Status",
    shortLabel: "Account",
    severity: "critical",
    description: "Role changes, course publication, and Enrolment endings.",
    roles: ["student", "instructor", "admin", "team_manager"],
  },
  team_licence_activity: {
    key: "team_licence_activity",
    label: "Team Licence Activity",
    shortLabel: "Team Licence",
    severity: "normal",
    description: "Seat claims and Team Licence seat status updates.",
    roles: ["team_manager"],
  },
  student_questions: {
    key: "student_questions",
    label: "Student Questions",
    shortLabel: "Questions",
    severity: "normal",
    description: "New top-level Student questions on your courses.",
    roles: ["instructor"],
  },
  course_enrolments: {
    key: "course_enrolments",
    label: "Course Enrolments",
    shortLabel: "Enrolments",
    severity: "normal",
    description: "New Individual Purchases and Seat claims on your courses.",
    roles: ["instructor"],
  },
  admin_operations: {
    key: "admin_operations",
    label: "Admin Operations",
    shortLabel: "Admin",
    severity: "critical",
    description: "New Open Refund Requests requiring Platform Admin review.",
    roles: ["admin"],
  },
};

export const NOTIFICATION_CATEGORY_LIST = Object.values(NOTIFICATION_CATEGORIES);

export interface CadenceNotificationData {
  [key: string]: string | number | boolean | null | undefined;
  title?: string;
  body?: string;
  category?: NotificationCategory;
  severity?: NotificationSeverity;
  action_url?: string;
  actor_name?: string;
  actor_role?: string;
  actor_avatar?: string | null;
  batch_count?: number;
  context_label?: string;
}

export interface KnockClientConfig {
  apiUrl: string;
  publicApiKey: string;
  feedChannelId: string;
  userId: string;
  userName: string;
  userToken: string;
}

export type PrototypeShellMode = "header-bell" | "nav-drawer" | "nav-page";
export type PrototypeToastMode = "all" | "critical" | "off";
export type PrototypeToastPosition = "top-right" | "bottom-left" | "bottom-right";
export type PrototypeFeedStateOverride = "live" | "loading" | "empty" | "error";

export function isNotificationCategory(
  value: unknown
): value is NotificationCategory {
  return (
    typeof value === "string" && value in NOTIFICATION_CATEGORIES
  );
}
