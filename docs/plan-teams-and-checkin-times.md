# Implementation plan: team management and per-person check-in times

Two features:

1. **Teams**: an admin or HR can create a team, rename it, and assign members to it.
2. **Check-in times**: an admin can give chosen people a different late cutoff from the default 09:30.

---

## Where things stand now

| Area | Current state | Where |
|---|---|---|
| Org teams | Hardcoded in the `TeamId` type and the `TEAMS` constant (offensive, defensive, ops/INT, product, hr) | `src/types.ts:3`, `src/store.ts:35` |
| Team labels on tasks | A `task_teams` table that already holds the same 5 ids. An admin can add names through `POST /api/tasks/teams` | `server/index.mjs:181`, `:204`, `:1579` |
| Membership | `people.team` (primary) plus `people.teams TEXT[]`. These are changed through `PATCH /api/people/:userId` (admin, officer, lead) | `server/index.mjs:960–1115` |
| HR | Can see teams read-only (`/teams` → `HrTeams`). HR cannot change people's teams | `src/admin/HrShell.tsx:88` |
| Late cutoff | Fixed at 09:30. `people.late_until` still exists, but a startup query resets it to `'09:30'` for everyone on every boot | `server/index.mjs:324–341` |
| Late cutoff (frontend) | `lateUntilOf()` / `lateCutoffFor()` ignore their arguments and always return 09:30. Callers already pass `lateUntilOf(person)`, so the plumbing is in place | `src/store.ts:21–33`, `:306` |
| Per-person times history | They used to exist and were removed in commit `c2bca17` ("attendance time change") | — |

---

## Part 1: Team management

### 1.1 Data model

**Decision:** use `task_teams` as the single team catalog instead of adding a second table. It already has the right ids, is already sent to the client as `db.taskTeams`, and admins already add names to it. One list means a new team shows up in user management, dashboards and the task sheet at the same time.

Schema changes in `server/index.mjs`, idempotent like the existing migrations:

```sql
ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE;
```

- Membership stays in `people.teams TEXT[]` / `people.team`. A join table would be cleaner, but it would mean rewriting every query that reads `teams`, and this feature doesn't need it.
- Deleting a team is a soft delete (`archived = TRUE`). Tasks and old records that point to it keep a readable name.

### 1.2 API (server/index.mjs)

Add a guard: `canManageTeams = (who) => who.role === "admin" || who.role === "hr"`.

| Method & path | Who | What it does |
|---|---|---|
| `POST /api/teams` `{ name }` | admin, HR | Creates a team. Reuse `uniqueTaskTeamId()` and the name checks from `/api/tasks/teams` (2–60 chars, unique regardless of case) |
| `PATCH /api/teams/:id` `{ name?, archived? }` | admin, HR | Renames or archives a team. Archiving is refused while the team still has active members |
| `PUT /api/teams/:id/members` `{ userIds: string[] }` | admin, HR | Sets the team's full member list in one transaction: adds the team id to `teams` for listed people and removes it for everyone else. If a person's `team` (primary) is no longer in their `teams`, it is set to `teams[0]` |

Rules for the members endpoint:
- Skip admins (they have no team) and inactive people.
- Refuse removals that would leave a non-admin with no team, since `PATCH /api/people` already requires "at least one team". Return the names of the people affected so the UI can show them.
- Return `{ state: await readState() }`, like the other endpoints.

Also add these:
- In `POST /api/people` and `PATCH /api/people/:userId`, check that every team id exists in `task_teams` and is not archived. Today any string is accepted.
- Have `/api/tasks/teams` forward to the same create function so there is only one code path.
- `readState()`: also select `archived` from `task_teams`.

### 1.3 Frontend types and store

- `src/types.ts`: change `TeamId` to `string`. Add `archived?: boolean` to `TaskTeam`. Optionally rename `TaskTeam` to `Team` and keep an alias.
- `src/store.ts`:
  - Replace the `TEAMS` constant with `teamCatalog(db)`, which returns `db.taskTeams` without archived teams. Keep the old 5 as a fallback only for when the list is empty.
  - Update `teamName`, `taskTeamLabel` and `defaultTaskTeam` to read from the catalog.
  - Add the actions `createTeam(name)`, `updateTeam(id, patch)` and `setTeamMembers(id, userIds)`.
- Replace every use of `TEAMS`: `admin/Dashboard.tsx`, `admin/HrShell.tsx`, `admin/UserManagement.tsx` (filter chips and the create form's team dropdown), `tasks/TaskAnalytics.tsx`, `tasks/TaskCards.tsx` and `tasks/TaskSheet.tsx`.

### 1.4 UI

New component `src/admin/TeamManagement.tsx`, used by both shells:
- A list of team cards showing name, member count, team leads and an Edit button.
- **New team** button: a dialog with a name field.
- **Manage members** dialog: a searchable checklist of active, non-admin people, with each person's other teams shown as small tags. On save it calls `setTeamMembers`.
- Rename and archive actions. Archive is disabled while the team has members, with a tooltip explaining why.

Routing:
- Admin: add `SideLink to="/teams"` and `<Route path="/teams" element={<TeamManagement />} />` in `AdminShell.tsx`.
- HR: in `HrShell.tsx`, change the existing `/teams` route from the read-only `HrTeams` to `TeamManagement`, and keep today's status view as a section or tab inside it.

---

## Part 2: Per-person check-in time (admin only)

### 2.1 Data model

Reuse the existing `people.late_until TEXT` column, with `'09:30'` as the default.

- **Remove** the startup reset in `server/index.mjs:324–333`. The `UPDATE people SET late_until = '09:30'` line and the `late_until = '09:30'` in the PSS018 upsert would undo the feature on every restart.
- Allow any `HH:MM` between `06:00` and `14:00`. The server checks this with a regex (`/^([01]\d|2[0-3]):[0-5]\d$/`) plus the range.
- Optional: add `late_until_set_by TEXT` / `late_until_set_at TIMESTAMPTZ` so there is a record of who changed it.

### 2.2 Server logic

- `lateCutoffAt(when, lateUntil = DEFAULT_LATE_UNTIL)` uses the time passed to it.
- `POST /api/attendance/check-in`: also select `late_until` for the person and pass it to `lateCutoffAt`.
- `PUT /api/attendance` (the manual edit at ~line 760): do the same.
- `readState()`: return `lateUntil: row.late_until || DEFAULT_LATE_UNTIL` instead of the hardcoded constant.
- `POST /api/people` and `PATCH /api/people/:userId`: stop forcing `DEFAULT_LATE_UNTIL`. Accept `lateUntil` **only when `who.role === "admin"`**. For anyone else, ignore the field and keep the stored value.
- New endpoint `PUT /api/check-in-times` `{ userIds: string[], lateUntil: string }`, admin only. It updates many people in one statement, and passing `lateUntil: "09:30"` resets them to the default.

### 2.3 Frontend

- `src/types.ts`: change `LateUntil` to `string`. Update the comment on `Person.lateUntil`.
- `src/store.ts`: `lateUntilOf(person)` returns `person?.lateUntil || DEFAULT_LATE_UNTIL`. `lateCutoffFor` and `attendanceStatus` use the time passed in. Callers in `attendanceStats.ts`, `App.tsx`, `HrShell.tsx` and others already pass `lateUntilOf(person)`, so they need no changes.
- Add the store action `setCheckInTime(userIds, lateUntil)`.
- UI (admin only):
  - **User management**: add a "Late after" column or badge where the time isn't 09:30. Add row checkboxes and a **Set check-in time** bulk action with a time input, Apply and Reset to 09:30.
  - **Person detail / edit**: add a single time input next to work mode.
- Replace the hardcoded text "Check-ins after 9:30 AM are late" in `TeamDashboard.tsx:204` and `HrShell.tsx:109` with "Late after the person's set check-in time (default 9:30 AM)". On the employee dashboard, show the person's own cutoff.

### 2.4 Past records

The `late` flag is stored on each attendance record when the person checks in, and past days read that stored flag (`store.ts:319`). A changed time therefore applies **from the next check-in onward**. If the person has already checked in today, their status today is recalculated with the new time, because today's status is computed live.

---

## Order of work

1. Server: remove the late-time reset, make `lateCutoffAt` take a time, and fix check-in, manual edit and `readState`.
2. Server: the check-in-time endpoint and the admin-only `lateUntil` on the people endpoints.
3. Frontend: store/types for check-in time, the user management bulk action, the person detail field, and the text changes.
4. Server: `archived` column, the team endpoints, and team-id validation on the people endpoints.
5. Frontend: change `TeamId` to string, replace `TEAMS` with `teamCatalog(db)` everywhere, and run `npm run build` to catch every place that needs updating.
6. Frontend: the `TeamManagement` page and its routes in both shells.
7. Check: `npm run build`, `npm run lint`, then the manual tests below with `npm run dev`.

Parts 1 and 2 are independent. Part 2 is smaller and can ship first.

## Manual test checklist

- Admin creates the team "Red Team", adds 3 people, and it appears in user management filters, the dashboards and the task-sheet team picker.
- HR (both `hr` and `hr-pss`) can do the same. Officers, leads and employees get a 403 from `/api/teams*`.
- Removing someone's only team is refused with a clear message. Archiving a team that still has members is refused.
- Admin sets person A to 10:00. A checks in at 09:45 and is on time, while person B checks in at 09:45 and is late.
- The time is still set after a server restart, which confirms the reset is gone.
- HR or a team lead sending `lateUntil` in `PATCH /api/people` does not change the time.
- Past attendance records keep their original late/on-time status.

## Open questions

1. Should the `hr-pss` account have the same team rights as `hr`? It is limited elsewhere (`isHrPss`). This plan assumes yes.
2. Should HR also be able to change check-in times, or only see them? This plan follows the request: only admins can change them, and everyone sees them read-only.
3. Do you also want a **team-level** default check-in time, for example all of Ops at 10:00, with per-person times overriding it? It's a small addition (`task_teams.late_until`) if needed.
