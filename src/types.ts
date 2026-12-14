export type Role = "admin" | "hr" | "team_lead" | "officer" | "employee";

/** Id of a row in the team list (task_teams), e.g. "offensive". Admin and HR can add more. */
export type TeamId = string;

export type WorkMode = "wfh" | "remote";

/** "HH:MM": check-ins after this time count as late. The default is 09:30. */
export type LateUntil = string;

export interface Person {
  userId: string;
  name: string;
  username: string;
  email: string;
  password: string;
  role: Role;
  team: TeamId | null;
  teams?: TeamId[];
  active?: boolean;
  joined?: string;
  /** This person's late cutoff, set by an admin. Missing means the 09:30 default. */
  lateUntil?: LateUntil;
  /** Legacy field; individual late exemptions are no longer supported. */
  lateAllowed?: boolean;
  officer?: boolean;
  mto?: boolean;
  workMode?: WorkMode | null;
  reportsTo?: string;
}

export interface AttendanceRecord {
  userId: string;
  date: string;
  checkIn: string;
  checkOut?: string;
  late: boolean;
  workedMinutes?: number;
  markedPresent?: boolean;
}

export interface LeaveRequest {
  id: string;
  userId: string;
  from: string;
  to: string;
  reason: string;
  status: "pending" | "approved" | "rejected";
  rejectionReason?: string;
}

export type TaskStatus = "open" | "in_progress" | "done";

export type TaskPriority = "low" | "medium" | "high";

export interface Task {
  id: string;
  title: string;
  brief: string;
  description: string;
  assigneeUserId: string;
  status: TaskStatus;
  priority: TaskPriority;
  /** Team the task is filed under (id from taskTeams). Falls back to the assignee's first org team. */
  team?: string;
  /** Person asked to review the work (admin, CISO, officer, or team lead). */
  reviewerUserId?: string;
  dueDate?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export type TaskCommentKind = "response" | "comment";

export interface TaskComment {
  id: string;
  taskId: string;
  authorUserId: string;
  body: string;
  /** "response" is the assignee's progress. "comment" is a CISO note written by an admin. */
  kind: TaskCommentKind;
  /** The sheet column (YYYY-MM-DD) this entry belongs to. */
  day: string;
  createdAt: string;
}

export type TaskActivityKind =
  | "created"
  | "status"
  | "reassigned"
  | "priority"
  | "team"
  | "reviewer"
  | "due"
  | "edited"
  | "description"
  | "comment";

export interface TaskActivity {
  id: string;
  taskId: string;
  actorUserId: string;
  kind: TaskActivityKind;
  detail: string;
  createdAt: string;
}

export interface TaskTeam {
  id: string;
  name: string;
  /** Archived teams take no new members but keep their name on old records. */
  archived?: boolean;
}

export interface PublicHoliday {
  date: string;
  name: string;
}

export interface WorkingDay {
  date: string;
  reason: string;
}

export interface Database {
  people: Person[];
  attendance: AttendanceRecord[];
  leave: LeaveRequest[];
  tasks: Task[];
  taskComments: TaskComment[];
  taskActivity: TaskActivity[];
  /** Review-date columns the admin opened on the task sheet (YYYY-MM-DD). */
  sheetDays: string[];
  /** Labels the admin can file tasks under, including ones they add. */
  taskTeams: TaskTeam[];
  publicHolidays: PublicHoliday[];
  workingDays: WorkingDay[];
}
