import express from "express";
import pg from "pg";
import EmbeddedPostgres from "embedded-postgres";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, "..", "data", process.env.PG_DATA || "pg");
const PORT = Number(process.env.PORT || 4000);
const PG_PORT = Number(process.env.PG_PORT || 5433);

mkdirSync(dataDir, { recursive: true });

const embedded = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: "pss",
  password: "pss",
  port: PG_PORT,
  persistent: true,
});

const pgConfig = {
  host: "127.0.0.1",
  port: PG_PORT,
  user: "pss",
  password: "pss",
  database: "pss_portal",
};

async function postgresIsUp() {
  const client = new pg.Client({ ...pgConfig, database: "postgres", connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

async function ensurePortalDatabase() {
  const admin = new pg.Client({ ...pgConfig, database: "postgres", connectionTimeoutMillis: 5000 });
  await admin.connect();
  try {
    const portal = await admin.query(`SELECT 1 FROM pg_database WHERE datname = 'pss_portal'`);
    if (portal.rowCount) return;
    const legacy = await admin.query(`SELECT 1 FROM pg_database WHERE datname = 'pss_attendance'`);
    if (legacy.rowCount) {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'pss_attendance' AND pid <> pg_backend_pid()`
      );
      await admin.query(`ALTER DATABASE pss_attendance RENAME TO pss_portal`);
      return;
    }
    await admin.query(`CREATE DATABASE pss_portal`);
  } finally {
    await admin.end();
  }
}

async function startDatabase() {
  if (await postgresIsUp()) {
    await ensurePortalDatabase();
    return new pg.Pool(pgConfig);
  }
  try {
    await embedded.initialise();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (!/already|exists|not empty/i.test(message) && message !== "undefined") throw error;
  }
  await embedded.start();
  try {
    await ensurePortalDatabase();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/already exists/i.test(message)) throw error;
  }
  return new pg.Pool(pgConfig);
}

const pool = await startDatabase();

await pool.query(`
  CREATE TABLE IF NOT EXISTS people (
    user_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    role TEXT NOT NULL,
    team TEXT,
    teams TEXT[] NOT NULL DEFAULT '{}',
    active BOOLEAN NOT NULL DEFAULT TRUE,
    joined DATE
  );

  ALTER TABLE people ADD COLUMN IF NOT EXISTS late_allowed BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE people ADD COLUMN IF NOT EXISTS late_until TEXT NOT NULL DEFAULT '09:30';
  ALTER TABLE people ALTER COLUMN late_until SET DEFAULT '09:30';
  ALTER TABLE people ADD COLUMN IF NOT EXISTS work_mode TEXT;
  ALTER TABLE people ADD COLUMN IF NOT EXISTS officer BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE people ADD COLUMN IF NOT EXISTS mto BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE people ADD COLUMN IF NOT EXISTS reports_to TEXT REFERENCES people(user_id) ON DELETE SET NULL;

  CREATE TABLE IF NOT EXISTS attendance (
    user_id TEXT NOT NULL REFERENCES people(user_id) ON DELETE CASCADE,
    date DATE NOT NULL,
    check_in TIMESTAMPTZ NOT NULL,
    check_out TIMESTAMPTZ,
    late BOOLEAN NOT NULL DEFAULT FALSE,
    worked_minutes INTEGER,
    PRIMARY KEY (user_id, date)
  );

  ALTER TABLE attendance ADD COLUMN IF NOT EXISTS marked_present BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE attendance ALTER COLUMN check_in DROP NOT NULL;

  CREATE TABLE IF NOT EXISTS leave_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES people(user_id) ON DELETE CASCADE,
    from_date DATE NOT NULL,
    to_date DATE NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    rejection_reason TEXT
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES people(user_id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    brief TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    assignee_user_id TEXT NOT NULL REFERENCES people(user_id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    created_by TEXT REFERENCES people(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  ALTER TABLE tasks ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'medium';
  ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_date DATE;
  ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
  ALTER TABLE tasks ADD COLUMN IF NOT EXISTS team TEXT;
  ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reviewer_user_id TEXT REFERENCES people(user_id) ON DELETE SET NULL;

  CREATE TABLE IF NOT EXISTS task_comments (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    author_user_id TEXT REFERENCES people(user_id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS task_activity (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    actor_user_id TEXT REFERENCES people(user_id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'comment';
  ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS entry_date DATE;

  CREATE TABLE IF NOT EXISTS sheet_days (
    day DATE PRIMARY KEY,
    added_by TEXT REFERENCES people(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS task_teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    added_by TEXT REFERENCES people(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS public_holidays (
    date DATE PRIMARY KEY,
    name TEXT NOT NULL,
    added_by TEXT REFERENCES people(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS working_days (
    date DATE PRIMARY KEY,
    reason TEXT NOT NULL DEFAULT '',
    added_by TEXT REFERENCES people(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`);

await pool.query(`
  INSERT INTO task_teams (id, name) VALUES
    ('offensive', 'Offensive'),
    ('defensive', 'Defensive'),
    ('ops', 'INT'),
    ('product', 'Product Development')
  ON CONFLICT (id) DO NOTHING
`);
await pool.query(`
  INSERT INTO task_teams (id, name)
  SELECT 'hr', 'HR'
  WHERE NOT EXISTS (
    SELECT 1 FROM task_teams WHERE id = 'hr' OR lower(btrim(name)) = 'hr'
  )
`);
// "INT Team" was a duplicate of INT. File those tasks under INT and drop the extra label
// before unknown task values are copied into task_teams.
await pool.query(`
  UPDATE tasks AS t
  SET team = 'ops'
  FROM task_teams AS tt
  WHERE t.team = tt.id
    AND tt.id <> 'ops'
    AND lower(regexp_replace(btrim(tt.name), '[-_]+', ' ', 'g')) = 'int team'
`);
await pool.query(`
  UPDATE tasks
  SET team = 'ops'
  WHERE lower(regexp_replace(btrim(team), '[-_]+', ' ', 'g')) = 'int team'
`);
await pool.query(`
  DELETE FROM task_teams
  WHERE id <> 'ops'
    AND lower(regexp_replace(btrim(name), '[-_]+', ' ', 'g')) = 'int team'
`);
await pool.query(`
  INSERT INTO task_teams (id, name)
  SELECT DISTINCT team, team FROM tasks
  WHERE team IS NOT NULL AND team <> '' AND team NOT IN (SELECT id FROM task_teams)
`);

// task_teams is the single team list: people are put on these teams, and tasks are filed under them.
// Admin and HR create teams and set their members. Archived teams keep their name on old records.
await pool.query(`ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE`);
await pool.query(`
  INSERT INTO task_teams (id, name)
  SELECT DISTINCT t, t FROM people, unnest(teams) AS t
  WHERE t IS NOT NULL AND t <> '' AND t NOT IN (SELECT id FROM task_teams)
  ON CONFLICT DO NOTHING
`);

// Task sheet columns start on 13 Oct 2026. Move older review dates and entries onto that day.
const SHEET_START_DAY = "2026-10-13";
await pool.query(`INSERT INTO sheet_days (day) VALUES ($1::date) ON CONFLICT (day) DO NOTHING`, [SHEET_START_DAY]);
await pool.query(
  `UPDATE task_comments AS c
   SET entry_date = $1::date
   WHERE c.entry_date < $1::date
     AND NOT EXISTS (
       SELECT 1 FROM task_comments AS x
       WHERE x.task_id = c.task_id
         AND x.entry_date = $1::date
         AND x.kind = c.kind
         AND x.author_user_id IS NOT DISTINCT FROM c.author_user_id
     )`,
  [SHEET_START_DAY]
);
await pool.query(`DELETE FROM task_comments WHERE entry_date < $1::date`, [SHEET_START_DAY]);
await pool.query(`DELETE FROM sheet_days WHERE day < $1::date`, [SHEET_START_DAY]);

// Comments written before the status sheet existed get a date and a kind so they show up as cells.
// Anything the assignee wrote is their response; everything else is a reviewer comment.
await pool.query(`UPDATE task_comments SET entry_date = created_at::date WHERE entry_date IS NULL`);
await pool.query(
  `UPDATE task_comments c SET kind = 'response'
   FROM tasks t
   WHERE c.task_id = t.id AND c.author_user_id = t.assignee_user_id AND c.kind <> 'response'`
);
await pool.query(`ALTER TABLE task_comments ALTER COLUMN entry_date SET DEFAULT CURRENT_DATE`);
await pool.query(`ALTER TABLE task_comments ALTER COLUMN entry_date SET NOT NULL`);

await pool.query(`UPDATE people SET mto = TRUE, role = 'employee' WHERE role = 'mto'`);

await pool.query(
  `INSERT INTO people (user_id, name, username, email, password, role, team, teams, active, joined)
   VALUES ('PSS001', 'PSS Admin', 'admin', 'admin@pss.local', 'admin123', 'admin', NULL, '{}', TRUE, CURRENT_DATE)
   ON CONFLICT (user_id) DO NOTHING`
);

await pool.query(
  `INSERT INTO people (user_id, name, username, email, password, role, team, teams, active, joined)
   VALUES ('HR001', 'HR', 'hr', 'hr@pss.local', 'hr123456', 'hr', NULL, '{}', TRUE, CURRENT_DATE)
   ON CONFLICT (user_id) DO NOTHING`
);

await pool.query(
  `INSERT INTO people (user_id, name, username, email, password, role, team, teams, active, joined)
   VALUES ('HR002', 'HR PSS', 'hr-pss', 'hr-pss@pss.local', 'hr123456', 'hr', NULL, '{}', TRUE, CURRENT_DATE)
   ON CONFLICT (user_id) DO NOTHING`
);

// The bundled snapshot (server/seed.sql, refreshed with `npm run seed:export`) is applied whenever
// its contents change, so pulling a new commit and restarting brings the server's data up to date.
// Every statement in it is an upsert or insert-if-missing, so rows written on the server are kept.
await pool.query(`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
const seedPath = path.join(__dirname, "seed.sql");
if (existsSync(seedPath)) {
  const seedSql = readFileSync(seedPath, "utf8");
  const seedHash = createHash("sha256").update(seedSql).digest("hex");
  const applied = await pool.query(`SELECT value FROM app_meta WHERE key = 'bundled_seed'`);
  if (applied.rows[0]?.value !== seedHash) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(seedSql);
      await client.query(
        `INSERT INTO app_meta (key, value) VALUES ('bundled_seed', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [seedHash]
      );
      await client.query("COMMIT");
      console.log("Loaded the bundled database.");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

await pool.query(`
  INSERT INTO people (user_id, name, username, email, password, role, team, teams, active, joined, late_allowed, late_until)
  VALUES ('PSS018', 'Umer Javed', 'umer_javed', 'umerjaved@local.pss', '123123123', 'employee', 'ops', ARRAY['ops']::text[], TRUE, CURRENT_DATE, FALSE, '09:30')
  ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name
`);
// Each person has their own late cutoff (people.late_until), set by an admin. Anything missing or malformed
// falls back to the shared default.
await pool.query(`UPDATE people SET late_allowed = FALSE`);

const DEFAULT_LATE_UNTIL = "09:30";
const LATE_UNTIL_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const LATE_UNTIL_MIN = "06:00";
const LATE_UNTIL_MAX = "14:00";
await pool.query(
  `UPDATE people SET late_until = $1 WHERE late_until IS NULL OR late_until !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`,
  [DEFAULT_LATE_UNTIL]
);

/** A valid check-in cutoff ("HH:MM" between 06:00 and 14:00), or null. */
const parseLateUntil = (value) => {
  const text = String(value ?? "").trim();
  if (!LATE_UNTIL_RE.test(text)) return null;
  if (text < LATE_UNTIL_MIN || text > LATE_UNTIL_MAX) return null;
  return text;
};

const lateUntilOfRow = (row) => (row && LATE_UNTIL_RE.test(String(row.late_until || "")) ? row.late_until : DEFAULT_LATE_UNTIL);

const lateCutoffAt = (when, lateUntil = DEFAULT_LATE_UNTIL) => {
  const cutoff = new Date(when);
  const [hour, minute] = (LATE_UNTIL_RE.test(String(lateUntil)) ? lateUntil : DEFAULT_LATE_UNTIL).split(":").map(Number);
  cutoff.setHours(hour, minute, 0, 0);
  return cutoff;
};

const localDate = (value = new Date()) => {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const isValidDateKey = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00`);
  return !Number.isNaN(date.getTime()) && localDate(date) === value;
};

async function getDaySchedule(dateStr) {
  const [holidayRes, workingRes] = await Promise.all([
    pool.query(`SELECT name FROM public_holidays WHERE date = $1`, [dateStr]),
    pool.query(`SELECT reason FROM working_days WHERE date = $1`, [dateStr]),
  ]);
  const isHoliday = holidayRes.rowCount > 0;
  const isWorkingOverride = workingRes.rowCount > 0;
  const weekday = new Date(`${dateStr}T12:00:00`).getDay();
  const isNaturalWeekend = weekday === 0 || weekday === 6;

  if (isHoliday) {
    return { isHoliday: true, isWorkingDay: false, holidayName: holidayRes.rows[0].name };
  }
  if (isWorkingOverride) {
    return { isHoliday: false, isWorkingDay: true, reason: workingRes.rows[0].reason };
  }
  return { isHoliday: false, isWorkingDay: !isNaturalWeekend };
}

async function readState() {
  const [people, attendance, leave, tasks, taskComments, taskActivity, sheetDays, taskTeams, publicHolidays, workingDays] = await Promise.all([
    pool.query(
      `SELECT user_id, name, username, email, role, team, teams, active, late_allowed, late_until, work_mode, officer, mto,
              reports_to, to_char(joined, 'YYYY-MM-DD') AS joined
       FROM people ORDER BY user_id`
    ),
    pool.query(
      `SELECT user_id, to_char(date, 'YYYY-MM-DD') AS date, check_in, check_out, late, worked_minutes, marked_present
       FROM attendance ORDER BY date DESC`
    ),
    pool.query(
      `SELECT id, user_id, to_char(from_date, 'YYYY-MM-DD') AS from_date, to_char(to_date, 'YYYY-MM-DD') AS to_date,
              reason, status, rejection_reason
       FROM leave_requests ORDER BY from_date DESC`
    ),
    pool.query(
      `SELECT id, title, brief, description, assignee_user_id, status, priority, team, reviewer_user_id, created_by, created_at, updated_at,
              completed_at, to_char(due_date, 'YYYY-MM-DD') AS due_date
       FROM tasks ORDER BY updated_at DESC`
    ),
    pool.query(
      `SELECT id, task_id, author_user_id, body, kind, to_char(entry_date, 'YYYY-MM-DD') AS day, created_at
       FROM task_comments ORDER BY created_at ASC`
    ),
    pool.query(
      `SELECT id, task_id, actor_user_id, kind, detail, created_at
       FROM task_activity ORDER BY created_at ASC`
    ),
    pool.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day FROM sheet_days ORDER BY day ASC`),
    pool.query(`SELECT id, name, archived FROM task_teams ORDER BY created_at ASC, name ASC`),
    pool.query(`SELECT to_char(date, 'YYYY-MM-DD') AS date, name FROM public_holidays ORDER BY date ASC`),
    pool.query(`SELECT to_char(date, 'YYYY-MM-DD') AS date, reason FROM working_days ORDER BY date ASC`),
  ]);

  return {
    people: people.rows.map((row) => ({
      userId: row.user_id,
      name: row.name,
      username: row.username,
      email: row.email,
      password: "",
      role: row.role,
      team: row.team,
      teams: row.teams ?? [],
      active: row.active,
      joined: row.joined || undefined,
      lateUntil: lateUntilOfRow(row),
      lateAllowed: false,
      officer: row.officer,
      mto: row.mto,
      workMode: row.work_mode || null,
      reportsTo: row.reports_to || undefined,
    })),
    attendance: attendance.rows.map((row) => ({
      userId: row.user_id,
      date: row.date,
      checkIn: row.check_in ? new Date(row.check_in).toISOString() : "",
      checkOut: row.check_out ? new Date(row.check_out).toISOString() : undefined,
      late: row.late,
      workedMinutes: row.worked_minutes ?? undefined,
      markedPresent: Boolean(row.marked_present),
    })),
    leave: leave.rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      from: row.from_date,
      to: row.to_date,
      reason: row.reason,
      status: row.status,
      rejectionReason: row.rejection_reason || undefined,
    })),
    tasks: tasks.rows.map((row) => ({
      id: row.id,
      title: row.title,
      brief: row.brief || "",
      description: row.description || "",
      assigneeUserId: row.assignee_user_id,
      status: row.status,
      priority: row.priority || "medium",
      team: row.team || undefined,
      reviewerUserId: row.reviewer_user_id || undefined,
      dueDate: row.due_date || undefined,
      createdBy: row.created_by || "",
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
    })),
    taskComments: taskComments.rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      authorUserId: row.author_user_id || "",
      body: row.body,
      kind: row.kind === "response" ? "response" : "comment",
      day: row.day,
      createdAt: new Date(row.created_at).toISOString(),
    })),
    taskActivity: taskActivity.rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      actorUserId: row.actor_user_id || "",
      kind: row.kind,
      detail: row.detail || "",
      createdAt: new Date(row.created_at).toISOString(),
    })),
    sheetDays: sheetDays.rows.map((row) => row.day),
    taskTeams: taskTeams.rows.map((row) => ({ id: row.id, name: row.name, archived: Boolean(row.archived) })),
    publicHolidays: publicHolidays.rows.map((row) => ({ date: row.date, name: row.name })),
    workingDays: workingDays.rows.map((row) => ({ date: row.date, reason: row.reason })),
  };
}

const TOKEN_TTL_SECONDS = 12 * 60 * 60;
const secretPath = path.join(__dirname, "..", "data", "jwt-secret");

const jwtSecret = () => {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (existsSync(secretPath)) return readFileSync(secretPath, "utf8").trim();
  const secret = randomBytes(32).toString("hex");
  writeFileSync(secretPath, secret, { mode: 0o600 });
  return secret;
};

const JWT_SECRET = jwtSecret();

const signToken = (payload) => {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", JWT_SECRET).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
};

const readToken = (token) => {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const expected = createHmac("sha256", JWT_SECRET).update(`${parts[0]}.${parts[1]}`).digest("base64url");
  const actual = Buffer.from(parts[2]);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
};

const bearerToken = (req) => {
  const header = req.header("authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
};

async function actor(req) {
  const payload = readToken(bearerToken(req));
  if (!payload?.sub || !payload?.sid || !payload.exp || payload.exp * 1000 < Date.now()) return null;
  const session = await pool.query(
    `SELECT id FROM sessions WHERE id = $1 AND user_id = $2 AND expires_at > NOW()`,
    [payload.sid, payload.sub]
  );
  if (!session.rows[0]) return null;
  const result = await pool.query(
    `SELECT user_id, username, role, team, teams, officer, mto FROM people WHERE user_id = $1 AND active = TRUE`,
    [payload.sub]
  );
  return result.rows[0] ?? null;
}

const isHrPss = (row) => Boolean(row) && row.role === "hr" && String(row.username || "").toLowerCase() === "hr-pss";

const isOfficerRow = (row) => Boolean(row) && (row.role === "officer" || row.officer);

const hasOfficerRank = (row) => Boolean(row) && row.role !== "admin" && isOfficerRow(row);

const hasTeamLeadRank = (row) =>
  Boolean(row) && row.role !== "admin" && !isOfficerRow(row) && (row.role === "team_lead" || row.mto);

const hasLeadRights = (row) => hasOfficerRank(row) || hasTeamLeadRank(row);

const isCisoRow = (row) =>
  Boolean(row) && (row.user_id === "PSS002" || String(row.username || "").toLowerCase() === "hassanazwar");

const rowTeams = (row) => (row?.teams?.length ? row.teams : row?.team ? [row.team] : []);

const canReceiveReports = (row) => {
  if (!row || row.active === false) return false;
  if (isCisoRow(row)) return true;
  if (row.role === "admin") return false;
  return row.role === "team_lead" || row.role === "officer" || Boolean(row.officer) || Boolean(row.mto) || hasTeamLeadRank(row);
};

const canReviewMember = (who, member) => {
  if (!member || member.role === "admin" || who.user_id === member.user_id) return false;
  if (member.reports_to !== who.user_id) return false;
  if (hasOfficerRank(who)) return !isOfficerRow(member);
  if (hasTeamLeadRank(who)) return !isOfficerRow(member) && member.role !== "team_lead" && !member.mto;
  return false;
};

const app = express();
app.use(express.json());
app.use(async (req, res, next) => {
  if (!req.path.startsWith("/api")) return next();
  if (req.path === "/api/health" || req.path === "/api/login" || req.path === "/api/logout") return next();
  const who = await actor(req);
  if (!who) {
    res.status(401).json({ error: "Your session has ended. Sign in again." });
    return;
  }
  next();
});

app.get("/api/health", async (_req, res) => {
  res.json({ ok: true, database: "postgresql", port: PG_PORT });
});

app.get("/api/state", async (_req, res) => {
  res.json(await readState());
});

app.post("/api/login", async (req, res) => {
  const identifier = String(req.body.identifier || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const result = await pool.query(
    `SELECT user_id, name, username, email, role, team, teams, active, password,
            to_char(joined, 'YYYY-MM-DD') AS joined
     FROM people
     WHERE username = $1 OR lower(email) = $1`,
    [identifier]
  );
  const row = result.rows[0];
  if (!row || row.password !== password) {
    res.status(401).json({ error: "Incorrect username, email, or password." });
    return;
  }
  if (!row.active) {
    res.status(403).json({ error: "This account is inactive." });
    return;
  }
  const sid = randomBytes(16).toString("hex");
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  await pool.query(`INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, to_timestamp($3))`, [sid, row.user_id, exp]);
  const token = signToken({ sub: row.user_id, sid, exp });
  res.json({
    token,
    userId: row.user_id,
    name: row.name,
    username: row.username,
    email: row.email,
    role: row.role,
    team: row.team,
    teams: row.teams ?? [],
    active: row.active,
    joined: row.joined || undefined,
  });
});

app.post("/api/logout", async (req, res) => {
  const payload = readToken(bearerToken(req));
  if (payload?.sid) await pool.query(`DELETE FROM sessions WHERE id = $1`, [payload.sid]);
  res.json({ ok: true });
});

app.post("/api/attendance/check-in", async (req, res) => {
  const who = await actor(req);
  if (!who) {
    res.status(401).json({ error: "Your session has ended. Sign in again." });
    return;
  }
  const userId = String(req.body.userId || "");
  if (userId !== who.user_id) {
    res.status(403).json({ error: "You can only check in for your own account." });
    return;
  }
  const now = new Date();
  const date = localDate(now);
  const person = await pool.query(
    `SELECT late_until, to_char(joined, 'YYYY-MM-DD') AS joined FROM people WHERE user_id = $1`,
    [userId]
  );
  const late = now.getTime() > lateCutoffAt(now, lateUntilOfRow(person.rows[0])).getTime();
  if (person.rows[0]?.joined && date < person.rows[0].joined) {
    res.status(400).json({ error: "Attendance cannot be recorded before your joining date." });
    return;
  }
  try {
    await pool.query(
      `INSERT INTO attendance (user_id, date, check_in, late) VALUES ($1, $2, $3, $4)`,
      [userId, date, now.toISOString(), late]
    );
  } catch (error) {
    if (error && error.code === "23505") {
      res.status(400).json({ error: "You already checked in today." });
      return;
    }
    throw error;
  }
  res.json({ state: await readState(), late });
});

app.post("/api/attendance/check-out", async (req, res) => {
  const who = await actor(req);
  if (!who) {
    res.status(401).json({ error: "Your session has ended. Sign in again." });
    return;
  }
  const userId = String(req.body.userId || "");
  if (userId !== who.user_id) {
    res.status(403).json({ error: "You can only check out for your own account." });
    return;
  }
  const now = new Date();
  const date = localDate(now);
  const existing = await pool.query(
    `SELECT check_in, check_out FROM attendance WHERE user_id = $1 AND date = $2`,
    [userId, date]
  );
  const row = existing.rows[0];
  if (!row) {
    res.status(400).json({ error: "Check in before you check out." });
    return;
  }
  if (!row.check_in) {
    res.status(400).json({ error: "A marked-present day does not have a check-in to check out." });
    return;
  }
  if (row.check_out) {
    res.status(400).json({ error: "You already checked out today." });
    return;
  }
  const worked = Math.max(0, Math.round((now.getTime() - new Date(row.check_in).getTime()) / 60000));
  await pool.query(
    `UPDATE attendance SET check_out = $3, worked_minutes = $4 WHERE user_id = $1 AND date = $2`,
    [userId, date, now.toISOString(), worked]
  );
  res.json({ state: await readState() });
});

const clockOn = (date, time) => {
  if (!isValidDateKey(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  if (hour > 23 || minute > 59) return null;
  return new Date(year, month - 1, day, hour, minute, 0, 0);
};

app.put("/api/attendance", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "hr" || isHrPss(who)) {
    res.status(403).json({ error: "Only HR can edit attendance." });
    return;
  }
  const userId = String(req.body.userId || "");
  const date = String(req.body.date || "");
  const checkIn = clockOn(date, String(req.body.checkIn || ""));
  const checkOutRaw = String(req.body.checkOut || "").trim();
  const checkOut = checkOutRaw ? clockOn(date, checkOutRaw) : null;
  if (!checkIn || (checkOutRaw && !checkOut)) {
    res.status(400).json({ error: "Enter a valid date and time." });
    return;
  }
  if (date > localDate()) {
    res.status(400).json({ error: "Choose today or a past day." });
    return;
  }
  const schedule = await getDaySchedule(date);
  if (!schedule.isWorkingDay && !schedule.isHoliday) {
    res.status(400).json({ error: "Saturday and Sunday are a weekend holiday." });
    return;
  }
  if (checkOut && checkOut.getTime() < checkIn.getTime()) {
    res.status(400).json({ error: "Check out cannot be before check in." });
    return;
  }
  const person = await pool.query(
    `SELECT user_id, late_until, to_char(joined, 'YYYY-MM-DD') AS joined FROM people WHERE user_id = $1`,
    [userId]
  );
  if (!person.rows[0]) {
    res.status(404).json({ error: "Person not found." });
    return;
  }
  if (person.rows[0].joined && date < person.rows[0].joined) {
    res.status(400).json({ error: "Attendance cannot be recorded before the person's joining date." });
    return;
  }
  const existing = await pool.query(
    `SELECT late FROM attendance WHERE user_id = $1 AND date = $2`,
    [userId, date]
  );
  const late =
    date < localDate()
      ? Boolean(existing.rows[0]?.late)
      : checkIn.getTime() > lateCutoffAt(checkIn, lateUntilOfRow(person.rows[0])).getTime();
  const worked = checkOut ? Math.max(0, Math.round((checkOut.getTime() - checkIn.getTime()) / 60000)) : null;
  await pool.query(
    `INSERT INTO attendance (user_id, date, check_in, check_out, late, worked_minutes)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (user_id, date) DO UPDATE SET
       check_in = EXCLUDED.check_in,
       check_out = EXCLUDED.check_out,
       late = EXCLUDED.late,
       worked_minutes = EXCLUDED.worked_minutes,
       marked_present = FALSE`,
    [userId, date, checkIn.toISOString(), checkOut ? checkOut.toISOString() : null, late, worked]
  );
  res.json({ state: await readState() });
});

app.delete("/api/attendance", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "hr" || isHrPss(who)) {
    res.status(403).json({ error: "Only HR can edit attendance." });
    return;
  }
  const userId = String(req.body.userId || "");
  const date = String(req.body.date || "");
  if (!isValidDateKey(date)) {
    res.status(400).json({ error: "Enter a valid date." });
    return;
  }
  const removed = await pool.query(`DELETE FROM attendance WHERE user_id = $1 AND date = $2`, [userId, date]);
  if (!removed.rowCount) {
    res.status(404).json({ error: "Attendance record not found." });
    return;
  }
  res.json({ state: await readState() });
});

app.post("/api/attendance/present", async (req, res) => {
  const who = await actor(req);
  if (!who || (who.role !== "admin" && who.role !== "hr")) {
    res.status(403).json({ error: "Only an admin or HR can change this status." });
    return;
  }
  const userId = String(req.body.userId || "");
  const date = String(req.body.date || "");
  const present = req.body.present !== false;
  if (!isValidDateKey(date)) {
    res.status(400).json({ error: "Enter a valid date." });
    return;
  }
  const schedule = await getDaySchedule(date);
  if (!schedule.isWorkingDay && !schedule.isHoliday) {
    res.status(400).json({ error: "Saturday and Sunday are a weekend holiday." });
    return;
  }
  if (date > localDate()) {
    res.status(400).json({ error: "Choose today or a past day." });
    return;
  }
  const person = await pool.query(
    `SELECT user_id, role, to_char(joined, 'YYYY-MM-DD') AS joined FROM people WHERE user_id = $1`,
    [userId]
  );
  if (!person.rows[0]) {
    res.status(404).json({ error: "Person not found." });
    return;
  }
  if (isHrPss(who) && (person.rows[0].role === "hr" || person.rows[0].role === "admin")) {
    res.status(400).json({ error: "That account cannot be changed." });
    return;
  }
  if (person.rows[0].joined && date < person.rows[0].joined) {
    res.status(400).json({ error: "Attendance cannot be recorded before the person's joining date." });
    return;
  }
  if (!present) {
    await pool.query(`DELETE FROM attendance WHERE user_id = $1 AND date = $2 AND check_in IS NULL`, [userId, date]);
    await pool.query(`UPDATE attendance SET marked_present = FALSE WHERE user_id = $1 AND date = $2`, [userId, date]);
    res.json({ state: await readState() });
    return;
  }
  await pool.query(
    `INSERT INTO attendance (user_id, date, check_in, late, marked_present)
     VALUES ($1, $2, NULL, FALSE, TRUE)
     ON CONFLICT (user_id, date) DO UPDATE SET marked_present = TRUE`,
    [userId, date]
  );
  res.json({ state: await readState() });
});

app.post("/api/people", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "admin") {
    res.status(403).json({ error: "Only an admin can create accounts." });
    return;
  }
  const body = req.body || {};
  const username = String(body.username || "").trim().toLowerCase().replace(/\s+/g, "");
  const email = String(body.email || "").trim().toLowerCase();
  const name = String(body.name || "").trim();
  const password = String(body.password || "");
  const role = body.role || "employee";
  if (!["admin", "team_lead", "officer", "employee"].includes(role)) {
    res.status(400).json({ error: "Choose a valid role." });
    return;
  }
  let team = role === "admin" ? null : body.team || null;
  let teams = team ? [team] : [];
  let reportsTo = role === "admin" ? null : String(body.reportsTo || "").trim() || null;
  if (reportsTo) {
    const managerResult = await pool.query(`SELECT * FROM people WHERE user_id = $1`, [reportsTo]);
    const manager = managerResult.rows[0];
    if (!canReceiveReports(manager)) {
      res.status(400).json({ error: "Choose a team lead, an officer, or the CISO." });
      return;
    }
    const managerTeams = rowTeams(manager);
    if (managerTeams.length) {
      teams = managerTeams;
      team = managerTeams[0];
    }
  }
  let lateUntil = DEFAULT_LATE_UNTIL;
  if (role !== "admin" && body.lateUntil !== undefined && body.lateUntil !== null && body.lateUntil !== "") {
    lateUntil = parseLateUntil(body.lateUntil);
    if (!lateUntil) {
      res.status(400).json({ error: `Choose a check-in time between ${LATE_UNTIL_MIN} and ${LATE_UNTIL_MAX}.` });
      return;
    }
  }
  const lateAllowed = false;
  const mto = role !== "admin" && Boolean(body.mto);
  const workMode = role === "admin" ? null : body.workMode || null;
  if (workMode !== null && workMode !== "wfh" && workMode !== "remote") {
    res.status(400).json({ error: "Choose work from home, remote, or neither." });
    return;
  }
  if (!name || !username || !email || !password) {
    res.status(400).json({ error: "Name, username, email, and password are required." });
    return;
  }
  if (!/^[a-z0-9._]{3,32}$/.test(username)) {
    res.status(400).json({ error: "Username must be 3–32 letters, numbers, dots, or underscores." });
    return;
  }
  if (password.length < 6) {
    res.status(400).json({ error: "Password must be at least 6 characters." });
    return;
  }
  if (role !== "admin" && !team) {
    res.status(400).json({ error: "Choose a team." });
    return;
  }
  if (role !== "admin" && (await unusableTeamIds(teams)).length) {
    res.status(400).json({ error: "Choose a team from the team list." });
    return;
  }
  const numbers = await pool.query(`SELECT user_id FROM people WHERE user_id ~ '^PSS[0-9]+$'`);
  const max = numbers.rows.reduce((highest, row) => {
    const value = Number(row.user_id.slice(3));
    return value > highest ? value : highest;
  }, 0);
  const userId = String(body.userId || `PSS${String(max + 1).padStart(3, "0")}`).trim().toUpperCase();
  if (!/^PSS\d+$/.test(userId)) {
    res.status(400).json({ error: "User ID must start with PSS, for example PSS002." });
    return;
  }
  try {
    await pool.query(
      `INSERT INTO people (user_id, name, username, email, password, role, team, teams, active, joined, late_allowed, late_until, work_mode, mto, reports_to)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,CURRENT_DATE,$9,$10,$11,$12,$13)`,
      [userId, name, username, email, password, role, team, teams, lateAllowed, lateUntil, workMode, mto, reportsTo]
    );
  } catch (error) {
    if (error && error.code === "23505") {
      res.status(400).json({ error: "That user ID, username, or email is already in use." });
      return;
    }
    throw error;
  }
  res.json({ state: await readState() });
});

const accountFields = (person, body) => {
  let name = person.name;
  let email = person.email;
  let username = person.username;
  let password = person.password;
  if (body.name !== undefined) {
    name = String(body.name || "").trim().replace(/\s+/g, " ");
    if (name.length < 2) return { error: "Enter the person's name." };
  }
  if (body.email !== undefined) {
    email = String(body.email || "").trim().toLowerCase();
    if (!email.includes("@")) return { error: "Enter a valid email." };
  }
  if (body.username !== undefined) {
    username = String(body.username || "").trim().toLowerCase().replace(/\s+/g, "");
    if (!/^[a-z0-9._]{3,32}$/.test(username)) {
      return { error: "Username must be 3–32 letters, numbers, dots, or underscores." };
    }
  }
  if (body.password !== undefined && String(body.password).length > 0) {
    password = String(body.password);
    if (password.length < 6) return { error: "Password must be at least 6 characters." };
  }
  return { name, email, username, password };
};

app.patch("/api/people/:userId", async (req, res) => {
  const who = await actor(req);
  if (!who || (who.role !== "admin" && !hasLeadRights(who))) {
    res.status(403).json({ error: "Only an admin, officer, team lead, or MTO can edit accounts." });
    return;
  }
  const userId = req.params.userId;
  const current = await pool.query(`SELECT * FROM people WHERE user_id = $1`, [userId]);
  if (!current.rows[0]) {
    res.status(404).json({ error: "Person not found." });
    return;
  }
  const person = current.rows[0];
  if (who.role !== "admin") {
    if (person.role === "admin") {
      res.status(403).json({ error: "You cannot edit an admin." });
      return;
    }
    if (who.user_id !== userId && person.reports_to !== who.user_id) {
      res.status(403).json({ error: "You can only update people who report to you." });
      return;
    }
    if (who.user_id !== userId && hasOfficerRank(who) && isOfficerRow(person)) {
      res.status(403).json({ error: "An admin updates other officers." });
      return;
    }
    if (who.user_id !== userId && hasTeamLeadRank(who) && (isOfficerRow(person) || person.role === "team_lead" || person.mto)) {
      res.status(403).json({ error: "An officer or admin updates officers, team leads, and MTOs." });
      return;
    }
    const active = req.body.active === undefined ? person.active : Boolean(req.body.active);
    if (active === false && who.user_id === userId) {
      res.status(400).json({ error: "You cannot deactivate the account you are using." });
      return;
    }
    // Only an admin changes check-in times; everyone else keeps the stored value.
    const lateUntil = lateUntilOfRow(person);
    const lateAllowed = false;
    const workMode = req.body.workMode === undefined ? person.work_mode : req.body.workMode || null;
    if (workMode !== null && workMode !== "wfh" && workMode !== "remote") {
      res.status(400).json({ error: "Choose work from home, remote, or neither." });
      return;
    }
    let role = person.role;
    if (req.body.role === "employee" && person.role === "officer") role = "employee";
    if (req.body.role === "officer" && person.role === "employee") role = "officer";
    let officer = req.body.officer === undefined ? person.officer : Boolean(req.body.officer);
    const mto = req.body.mto === undefined ? person.mto : Boolean(req.body.mto);
    if (role === "officer") officer = false;
    const account = accountFields(person, req.body || {});
    if (account.error) {
      res.status(400).json({ error: account.error });
      return;
    }
    try {
      await pool.query(
        `UPDATE people SET role = $2, active = $3, late_allowed = $4, late_until = $5, work_mode = $6, officer = $7, mto = $8, email = $9, username = $10, password = $11, name = $12 WHERE user_id = $1`,
        [userId, role, active, lateAllowed, lateUntil, workMode, officer, mto, account.email, account.username, account.password, account.name]
      );
    } catch (error) {
      if (error && error.code === "23505") {
        res.status(400).json({ error: "That username or email is already in use." });
        return;
      }
      throw error;
    }
    res.json({ state: await readState() });
    return;
  }
  const role = req.body.role ?? person.role;
  if (!["admin", "team_lead", "officer", "employee"].includes(role)) {
    res.status(400).json({ error: "Choose a valid role." });
    return;
  }
  let teams = req.body.teams ?? person.teams ?? [];
  let team = req.body.team === undefined ? person.team : req.body.team;
  if (role === "admin") {
    teams = [];
    team = null;
  } else if (!teams.length && team) {
    teams = [team];
  }
  if (role !== "admin" && !teams.length) {
    res.status(400).json({ error: "A person must stay on at least one team." });
    return;
  }
  if (role !== "admin") {
    // Teams the person is already on may stay even if archived; new ones must be live teams.
    const added = teams.filter((item) => !rowTeams(person).includes(item));
    if ((await unusableTeamIds(added)).length) {
      res.status(400).json({ error: "Choose a team from the team list." });
      return;
    }
  }
  const active = req.body.active === undefined ? person.active : Boolean(req.body.active);
  if (active === false && who.user_id === userId) {
    res.status(400).json({ error: "You cannot deactivate the account you are using." });
    return;
  }
  let lateUntil = lateUntilOfRow(person);
  if (req.body.lateUntil !== undefined) {
    lateUntil = req.body.lateUntil === null || req.body.lateUntil === "" ? DEFAULT_LATE_UNTIL : parseLateUntil(req.body.lateUntil);
    if (!lateUntil) {
      res.status(400).json({ error: `Choose a check-in time between ${LATE_UNTIL_MIN} and ${LATE_UNTIL_MAX}.` });
      return;
    }
  }
  let lateAllowed = false;
  let workMode = req.body.workMode === undefined ? person.work_mode : req.body.workMode || null;
  let officer = req.body.officer === undefined ? person.officer : Boolean(req.body.officer);
  let mto = req.body.mto === undefined ? person.mto : Boolean(req.body.mto);
  if (role === "admin") {
    lateUntil = DEFAULT_LATE_UNTIL;
    lateAllowed = false;
    workMode = null;
    officer = false;
    mto = false;
  }
  if (role === "officer") officer = false;
  if (workMode !== null && workMode !== "wfh" && workMode !== "remote") {
    res.status(400).json({ error: "Choose work from home, remote, or neither." });
    return;
  }
  let reportsTo = person.reports_to || null;
  if (req.body.reportsTo !== undefined) {
    reportsTo = String(req.body.reportsTo || "").trim() || null;
  }
  if (role === "admin") reportsTo = null;
  if (reportsTo) {
    if (reportsTo === userId) {
      res.status(400).json({ error: "A person cannot report to themselves." });
      return;
    }
    const managerResult = await pool.query(`SELECT * FROM people WHERE user_id = $1`, [reportsTo]);
    const manager = managerResult.rows[0];
    if (!canReceiveReports(manager)) {
      res.status(400).json({ error: "Choose a team lead, an officer, or the CISO." });
      return;
    }
    if (manager.reports_to === userId) {
      res.status(400).json({ error: "That person already reports to this account." });
      return;
    }
    if (req.body.reportsTo !== undefined) {
      const managerTeams = rowTeams(manager);
      if (managerTeams.length) {
        teams = managerTeams;
        team = managerTeams[0];
      }
    }
  }
  const account = accountFields(person, req.body || {});
  if (account.error) {
    res.status(400).json({ error: account.error });
    return;
  }
  try {
    await pool.query(
      `UPDATE people SET role = $2, team = $3, teams = $4, active = $5, late_allowed = $6, late_until = $7, work_mode = $8, officer = $9, mto = $10, email = $11, username = $12, password = $13, name = $14, reports_to = $15 WHERE user_id = $1`,
      [userId, role, teams[0] ?? team ?? null, teams, active, lateAllowed, lateUntil, workMode, officer, mto, account.email, account.username, account.password, account.name, reportsTo]
    );
  } catch (error) {
    if (error && error.code === "23505") {
      res.status(400).json({ error: "That username or email is already in use." });
      return;
    }
    throw error;
  }
  res.json({ state: await readState() });
});

// Admin sets the late cutoff for several people at once. "09:30" (or empty) puts them back on the default.
app.put("/api/check-in-times", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "admin") {
    res.status(403).json({ error: "Only an admin can change check-in times." });
    return;
  }
  const userIds = Array.isArray(req.body.userIds) ? [...new Set(req.body.userIds.map((id) => String(id)))] : [];
  if (!userIds.length) {
    res.status(400).json({ error: "Choose at least one person." });
    return;
  }
  const raw = req.body.lateUntil;
  const lateUntil = raw === null || raw === undefined || raw === "" ? DEFAULT_LATE_UNTIL : parseLateUntil(raw);
  if (!lateUntil) {
    res.status(400).json({ error: `Choose a check-in time between ${LATE_UNTIL_MIN} and ${LATE_UNTIL_MAX}.` });
    return;
  }
  const updated = await pool.query(
    `UPDATE people SET late_until = $2 WHERE user_id = ANY($1::text[]) AND role <> 'admin'`,
    [userIds, lateUntil]
  );
  if (!updated.rowCount) {
    res.status(404).json({ error: "None of those people can have a check-in time." });
    return;
  }
  res.json({ state: await readState(), updated: updated.rowCount });
});

app.delete("/api/people/:userId", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "admin") {
    res.status(403).json({ error: "Only an admin can delete accounts." });
    return;
  }
  const userId = req.params.userId;
  if (who.user_id === userId) {
    res.status(400).json({ error: "You cannot delete the account you are signed in with." });
    return;
  }
  const removed = await pool.query(`DELETE FROM people WHERE user_id = $1`, [userId]);
  if (!removed.rowCount) {
    res.status(404).json({ error: "Person not found." });
    return;
  }
  res.json({ state: await readState() });
});

app.post("/api/leave/grant", async (req, res) => {
  const who = await actor(req);
  if (!isHrPss(who)) {
    res.status(403).json({ error: "Only the HR PSS account can record leave for other people." });
    return;
  }
  const userId = String(req.body.userId || "");
  const from = String(req.body.from || "");
  const to = String(req.body.to || "");
  const reason = String(req.body.reason || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !reason) {
    res.status(400).json({ error: "Enter the person, dates, and a reason." });
    return;
  }
  if (to < from) {
    res.status(400).json({ error: "The end date cannot be before the start date." });
    return;
  }
  const person = await pool.query(`SELECT user_id, role FROM people WHERE user_id = $1`, [userId]);
  if (!person.rows[0]) {
    res.status(404).json({ error: "Person not found." });
    return;
  }
  if (person.rows[0].role === "hr" || person.rows[0].role === "admin") {
    res.status(400).json({ error: "Leave cannot be recorded for an HR or admin account." });
    return;
  }
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO leave_requests (id, user_id, from_date, to_date, reason, status)
     VALUES ($1,$2,$3,$4,$5,'approved')`,
    [id, userId, from, to, reason]
  );
  res.json({ state: await readState() });
});

app.post("/api/leave", async (req, res) => {
  const { userId, from, to, reason } = req.body || {};
  if (!from || !to || !String(reason || "").trim()) {
    res.status(400).json({ error: "Enter the dates and a reason." });
    return;
  }
  if (to < from) {
    res.status(400).json({ error: "The end date cannot be before the start date." });
    return;
  }
  if (from < localDate()) {
    res.status(400).json({ error: "You cannot request leave for a past date." });
    return;
  }
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO leave_requests (id, user_id, from_date, to_date, reason, status)
     VALUES ($1,$2,$3,$4,$5,'pending')`,
    [id, userId, from, to, String(reason).trim()]
  );
  res.json({ state: await readState() });
});

app.patch("/api/account", async (req, res) => {
  const who = await actor(req);
  if (!who) {
    res.status(401).json({ error: "Sign in to update your account." });
    return;
  }
  const currentPassword = String(req.body.currentPassword || "");
  const nextEmail = req.body.email === undefined ? null : String(req.body.email || "").trim().toLowerCase();
  const nextPassword = req.body.password === undefined ? null : String(req.body.password || "");
  const current = await pool.query(`SELECT password FROM people WHERE user_id = $1`, [who.user_id]);
  if (!current.rows[0] || current.rows[0].password !== currentPassword) {
    res.status(400).json({ error: "Current password is incorrect." });
    return;
  }
  if (nextEmail !== null && !nextEmail.includes("@")) {
    res.status(400).json({ error: "Enter a valid email." });
    return;
  }
  if (nextPassword !== null && nextPassword.length < 6) {
    res.status(400).json({ error: "Password must be at least 6 characters." });
    return;
  }
  if (nextEmail === null && nextPassword === null) {
    res.status(400).json({ error: "Enter a new email or password." });
    return;
  }
  try {
    await pool.query(
      `UPDATE people SET email = COALESCE($2, email), password = COALESCE($3, password) WHERE user_id = $1`,
      [who.user_id, nextEmail, nextPassword]
    );
    if (nextPassword !== null) {
      const session = readToken(bearerToken(req));
      await pool.query(`DELETE FROM sessions WHERE user_id = $1 AND id <> $2`, [who.user_id, session?.sid ?? ""]);
    }
  } catch (error) {
    if (error && error.code === "23505") {
      res.status(400).json({ error: "That email is already in use." });
      return;
    }
    throw error;
  }
  res.json({ state: await readState() });
});

app.post("/api/leave/:id/review", async (req, res) => {
  const who = await actor(req);
  if (!who || (who.role !== "admin" && !hasLeadRights(who))) {
    res.status(403).json({ error: "Only an admin, officer, team lead, or MTO can review leave." });
    return;
  }
  const decision = req.body.decision;
  const note = String(req.body.rejectionReason || "").trim();
  const existing = await pool.query(`SELECT * FROM leave_requests WHERE id = $1`, [req.params.id]);
  const request = existing.rows[0];
  if (!request) {
    res.status(404).json({ error: "Leave request not found." });
    return;
  }
  if (request.status !== "pending" && who.role !== "admin") {
    res.status(400).json({ error: "This request was already reviewed." });
    return;
  }
  if (request.user_id === who.user_id) {
    res.status(400).json({ error: "You cannot review your own request." });
    return;
  }
  if (who.role !== "admin") {
    const owner = await pool.query(`SELECT role, team, teams, officer, mto FROM people WHERE user_id = $1`, [request.user_id]);
    const member = owner.rows[0];
    if (!canReviewMember(who, member)) {
      res.status(403).json({ error: "You can only review leave for people below your role on your team." });
      return;
    }
  }
  if (decision === "rejected" && !note) {
    res.status(400).json({ error: "A rejection reason is required." });
    return;
  }
  await pool.query(
    `UPDATE leave_requests SET status = $2, rejection_reason = $3 WHERE id = $1`,
    [req.params.id, decision, decision === "rejected" ? note : null]
  );
  res.json({ state: await readState() });
});

const TASK_STATUSES = new Set(["open", "in_progress", "done"]);
const TASK_PRIORITIES = new Set(["low", "medium", "high"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const slugifyTeam = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "team";

async function uniqueTaskTeamId(name) {
  const base = slugifyTeam(name);
  let id = base;
  let n = 2;
  while (true) {
    const exists = await pool.query(`SELECT 1 FROM task_teams WHERE id = $1`, [id]);
    if (!exists.rowCount) return id;
    id = `${base}-${n}`;
    n += 1;
  }
}

async function findTaskTeam(id) {
  if (!id) return null;
  const result = await pool.query(`SELECT id, name FROM task_teams WHERE id = $1`, [id]);
  return result.rows[0] ?? null;
}

const taskStatusLabel = (status) => (status === "in_progress" ? "In progress" : status === "done" ? "Done" : "Open");
const taskPriorityLabel = (priority) => priority.charAt(0).toUpperCase() + priority.slice(1);

async function personRow(userId) {
  const result = await pool.query(
    `SELECT user_id, name, role, team, teams, active, officer, mto FROM people WHERE user_id = $1`,
    [userId]
  );
  return result.rows[0] ?? null;
}

const isTaskAssignable = (row) => Boolean(row) && row.active && row.role !== "admin" && row.role !== "hr";

const rowsShareTeam = (left, right) => rowTeams(left).some((team) => rowTeams(right).includes(team));

const canAssignTasks = (who) => Boolean(who) && (who.role === "admin" || hasLeadRights(who));

const canAssignTo = (who, person) => {
  if (!isTaskAssignable(person)) return false;
  if (who.role === "admin") return true;
  if (!hasLeadRights(who)) return false;
  return rowsShareTeam(who, person);
};

const isTaskOwner = (who, task) => who.role === "admin" || task.created_by === who.user_id;

const canBeTaskReviewer = (row, assigneeUserId) =>
  Boolean(row) &&
  row.active !== false &&
  row.role !== "hr" &&
  row.user_id !== assigneeUserId &&
  (row.role === "admin" || hasLeadRights(row) || isCisoRow(row));

const canWriteCisoComment = (who) => Boolean(who) && who.role === "admin";

const canCommentOnTask = (who, task) =>
  Boolean(who) && who.role !== "hr" && (canWriteCisoComment(who) || who.user_id === task.assignee_user_id);

async function logActivity(taskId, actorId, kind, detail = "") {
  await pool.query(
    `INSERT INTO task_activity (id, task_id, actor_user_id, kind, detail) VALUES ($1,$2,$3,$4,$5)`,
    [crypto.randomUUID(), taskId, actorId, kind, detail]
  );
}

app.post("/api/tasks", async (req, res) => {
  const who = await actor(req);
  if (!canAssignTasks(who)) {
    res.status(403).json({ error: "Only an admin, officer, team lead, or MTO can add a task." });
    return;
  }
  const title = String(req.body.title || "").trim();
  const brief = String(req.body.brief || "").trim();
  const assigneeUserId = String(req.body.assigneeUserId || "").trim();
  const priority = String(req.body.priority || "medium");
  const dueDate = req.body.dueDate ? String(req.body.dueDate) : null;
  const team = req.body.team ? String(req.body.team) : null;
  const reviewerUserId = req.body.reviewerUserId ? String(req.body.reviewerUserId).trim() : null;
  const review = String(req.body.review || "").trim();
  if (!title) {
    res.status(400).json({ error: "Enter a title." });
    return;
  }
  if (!TASK_PRIORITIES.has(priority)) {
    res.status(400).json({ error: "Choose a valid priority." });
    return;
  }
  if (dueDate && !DATE_RE.test(dueDate)) {
    res.status(400).json({ error: "Enter a valid due date." });
    return;
  }
  const teamRow = team ? await findTaskTeam(team) : null;
  if (team && !teamRow) {
    res.status(400).json({ error: "Choose a valid team." });
    return;
  }
  const assignee = await personRow(assigneeUserId);
  if (!canAssignTo(who, assignee)) {
    res.status(400).json({
      error: who.role === "admin" ? "Choose an active team member." : "You can only assign tasks to people on your team.",
    });
    return;
  }
  let reviewer = null;
  if (reviewerUserId) {
    reviewer = await personRow(reviewerUserId);
    if (!canBeTaskReviewer(reviewer, assigneeUserId)) {
      res.status(400).json({ error: "Choose an admin, officer, or team lead to review this task." });
      return;
    }
  }
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, title, brief, description, assignee_user_id, status, priority, due_date, team, reviewer_user_id, created_by)
     VALUES ($1,$2,$3,'',$4,'open',$5,$6,$7,$8,$9)`,
    [id, title, brief, assigneeUserId, priority, dueDate, team, reviewerUserId, who.user_id]
  );
  const createdBits = [`Assigned to ${assignee.name}`];
  if (teamRow) createdBits.push(teamRow.name);
  if (reviewer) createdBits.push(`Reviewed by ${reviewer.name}`);
  await logActivity(id, who.user_id, "created", createdBits.join(" · "));
  if (review) {
    await pool.query(
      `INSERT INTO task_comments (id, task_id, author_user_id, body, kind, entry_date) VALUES ($1,$2,$3,$4,'comment',$5)`,
      [crypto.randomUUID(), id, who.user_id, review, localDate()]
    );
    await logActivity(id, who.user_id, "comment", "comment");
  }
  res.json({ state: await readState(), taskId: id });
});

app.patch("/api/tasks/:id", async (req, res) => {
  const who = await actor(req);
  if (!who) {
    res.status(401).json({ error: "Sign in to update a task." });
    return;
  }
  const existing = await pool.query(`SELECT * FROM tasks WHERE id = $1`, [req.params.id]);
  const task = existing.rows[0];
  if (!task) {
    res.status(404).json({ error: "Task not found." });
    return;
  }
  const owner = isTaskOwner(who, task);
  const assignee = who.user_id === task.assignee_user_id;
  if (!owner && !assignee) {
    res.status(403).json({ error: "You cannot update this task." });
    return;
  }
  const body = req.body || {};
  if (body.status !== undefined && who.role !== "admin") {
    res.status(403).json({ error: "Only an admin can open or close a task." });
    return;
  }
  const touchesMeta =
    body.title !== undefined ||
    body.brief !== undefined ||
    body.assigneeUserId !== undefined ||
    body.priority !== undefined ||
    body.dueDate !== undefined ||
    body.team !== undefined ||
    body.reviewerUserId !== undefined;
  if (touchesMeta && !owner) {
    res.status(403).json({ error: "You can only update the description." });
    return;
  }
  if (body.description !== undefined && !assignee && !owner) {
    res.status(403).json({ error: "Only the assignee can write the description." });
    return;
  }
  if (!touchesMeta && body.description === undefined && body.status === undefined) {
    res.status(400).json({ error: "Nothing to update." });
    return;
  }

  const title = body.title === undefined ? task.title : String(body.title || "").trim();
  const brief = body.brief === undefined ? task.brief : String(body.brief || "").trim();
  const description = body.description === undefined ? task.description : String(body.description || "").trim();
  const assigneeUserId = body.assigneeUserId === undefined ? task.assignee_user_id : String(body.assigneeUserId || "").trim();
  const status = body.status === undefined ? task.status : String(body.status || "");
  const priority = body.priority === undefined ? task.priority : String(body.priority || "");
  const currentDue = task.due_date ? localDate(new Date(task.due_date)) : null;
  const dueDate = body.dueDate === undefined ? currentDue : body.dueDate ? String(body.dueDate) : null;
  const team = body.team === undefined ? task.team || null : body.team ? String(body.team) : null;
  const reviewerUserId =
    body.reviewerUserId === undefined ? task.reviewer_user_id || null : body.reviewerUserId ? String(body.reviewerUserId) : null;

  if (!title) {
    res.status(400).json({ error: "Enter a title." });
    return;
  }
  if (!TASK_STATUSES.has(status)) {
    res.status(400).json({ error: "Choose a valid status." });
    return;
  }
  if (!TASK_PRIORITIES.has(priority)) {
    res.status(400).json({ error: "Choose a valid priority." });
    return;
  }
  if (dueDate && !DATE_RE.test(dueDate)) {
    res.status(400).json({ error: "Enter a valid due date." });
    return;
  }
  const teamRow = team ? await findTaskTeam(team) : null;
  if (team && !teamRow) {
    res.status(400).json({ error: "Choose a valid team." });
    return;
  }
  let newAssignee = null;
  if (assigneeUserId !== task.assignee_user_id) {
    newAssignee = await personRow(assigneeUserId);
    if (!canAssignTo(who, newAssignee)) {
      res.status(400).json({
        error: who.role === "admin" ? "Choose an active team member." : "You can only assign tasks to people on your team.",
      });
      return;
    }
  }
  let newReviewer = null;
  if (reviewerUserId && reviewerUserId !== (task.reviewer_user_id || null)) {
    newReviewer = await personRow(reviewerUserId);
    if (!canBeTaskReviewer(newReviewer, assigneeUserId)) {
      res.status(400).json({ error: "Choose an admin, officer, or team lead to review this task." });
      return;
    }
  } else if (reviewerUserId && reviewerUserId === assigneeUserId) {
    res.status(400).json({ error: "The reviewer cannot be the person the task is assigned to." });
    return;
  }

  const completedAt =
    status === "done" ? (task.status === "done" && task.completed_at ? task.completed_at : new Date()) : null;

  await pool.query(
    `UPDATE tasks
     SET title = $2, brief = $3, description = $4, assignee_user_id = $5, status = $6, priority = $7, due_date = $8,
         completed_at = $9, team = $10, reviewer_user_id = $11, updated_at = NOW()
     WHERE id = $1`,
    [task.id, title, brief, description, assigneeUserId, status, priority, dueDate, completedAt, team, reviewerUserId]
  );

  if (status !== task.status) await logActivity(task.id, who.user_id, "status", taskStatusLabel(status));
  if (newAssignee) await logActivity(task.id, who.user_id, "reassigned", newAssignee.name);
  if (priority !== task.priority) await logActivity(task.id, who.user_id, "priority", taskPriorityLabel(priority));
  if (team !== (task.team || null)) await logActivity(task.id, who.user_id, "team", teamRow?.name || "");
  if (reviewerUserId !== (task.reviewer_user_id || null)) {
    const named = newReviewer?.name ?? (reviewerUserId ? (await personRow(reviewerUserId))?.name : "");
    await logActivity(task.id, who.user_id, "reviewer", named || "");
  }
  if (dueDate !== currentDue) await logActivity(task.id, who.user_id, "due", dueDate || "");
  if (title !== task.title || brief !== task.brief) await logActivity(task.id, who.user_id, "edited", "");
  if (description !== task.description) await logActivity(task.id, who.user_id, "description", "");

  res.json({ state: await readState() });
});

app.post("/api/tasks/:id/comments", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role === "hr") {
    res.status(403).json({ error: "You cannot comment on tasks." });
    return;
  }
  const text = String(req.body.body || "").trim();
  if (!text) {
    res.status(400).json({ error: "Enter a comment." });
    return;
  }
  const existing = await pool.query(`SELECT * FROM tasks WHERE id = $1`, [req.params.id]);
  const task = existing.rows[0];
  if (!task) {
    res.status(404).json({ error: "Task not found." });
    return;
  }
  if (task.status === "done") {
    res.status(400).json({ error: "This task is closed. Reopen it to write more." });
    return;
  }
  if (!canCommentOnTask(who, task)) {
    res.status(403).json({ error: "Only the assigned person can post progress, and only an admin can post a CISO comment." });
    return;
  }
  const kind = who.user_id === task.assignee_user_id ? "response" : "comment";
  await pool.query(
    `INSERT INTO task_comments (id, task_id, author_user_id, body, kind, entry_date) VALUES ($1,$2,$3,$4,$5,$6)`,
    [crypto.randomUUID(), task.id, who.user_id, text, kind, localDate()]
  );
  await pool.query(`UPDATE tasks SET updated_at = NOW() WHERE id = $1`, [task.id]);
  await logActivity(task.id, who.user_id, "comment", kind);
  res.json({ state: await readState() });
});

// --- Teams -------------------------------------------------------------------------------------
// One list (task_teams) holds every team. Admin and HR create teams, rename or archive them, and
// set who is on them. Membership lives in people.teams (primary team in people.team).

const canManageTeams = (row) => Boolean(row) && (row.role === "admin" || row.role === "hr");

const teamNameError = (name) => {
  if (name.length < 2) return "Enter a team name.";
  if (name.length > 60) return "Team names can be 60 characters at most.";
  return null;
};

/** Creates a team, or returns the existing one with that name. An archived one is brought back. */
async function createTeamRow(name, addedBy) {
  const existing = await pool.query(`SELECT id, archived FROM task_teams WHERE lower(name) = lower($1)`, [name]);
  if (existing.rowCount) {
    if (existing.rows[0].archived) {
      await pool.query(`UPDATE task_teams SET archived = FALSE WHERE id = $1`, [existing.rows[0].id]);
    }
    return { id: existing.rows[0].id, created: false };
  }
  const id = await uniqueTaskTeamId(name);
  await pool.query(`INSERT INTO task_teams (id, name, added_by) VALUES ($1, $2, $3)`, [id, name, addedBy]);
  return { id, created: true };
}

/** Team ids from `ids` that are unknown or archived. */
async function unusableTeamIds(ids) {
  const wanted = [...new Set((ids ?? []).filter(Boolean).map(String))];
  if (!wanted.length) return [];
  const found = await pool.query(`SELECT id FROM task_teams WHERE id = ANY($1::text[]) AND archived = FALSE`, [wanted]);
  const ok = new Set(found.rows.map((row) => row.id));
  return wanted.filter((id) => !ok.has(id));
}

app.post("/api/tasks/teams", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "admin") {
    res.status(403).json({ error: "Only the admin adds team names." });
    return;
  }
  const name = String(req.body.name || "").trim().replace(/\s+/g, " ");
  const problem = teamNameError(name);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  const team = await createTeamRow(name, who.user_id);
  res.json({ state: await readState(), teamId: team.id });
});

app.post("/api/teams", async (req, res) => {
  const who = await actor(req);
  if (!canManageTeams(who)) {
    res.status(403).json({ error: "Only an admin or HR can create teams." });
    return;
  }
  const name = String(req.body.name || "").trim().replace(/\s+/g, " ");
  const problem = teamNameError(name);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  const existing = await pool.query(`SELECT archived FROM task_teams WHERE lower(name) = lower($1)`, [name]);
  if (existing.rowCount && !existing.rows[0].archived) {
    res.status(400).json({ error: "A team with that name already exists." });
    return;
  }
  const team = await createTeamRow(name, who.user_id);
  res.json({ state: await readState(), teamId: team.id, created: team.created });
});

app.patch("/api/teams/:id", async (req, res) => {
  const who = await actor(req);
  if (!canManageTeams(who)) {
    res.status(403).json({ error: "Only an admin or HR can change teams." });
    return;
  }
  const id = req.params.id;
  const current = await pool.query(`SELECT id, name, archived FROM task_teams WHERE id = $1`, [id]);
  const team = current.rows[0];
  if (!team) {
    res.status(404).json({ error: "Team not found." });
    return;
  }
  let name = team.name;
  if (req.body.name !== undefined) {
    name = String(req.body.name || "").trim().replace(/\s+/g, " ");
    const problem = teamNameError(name);
    if (problem) {
      res.status(400).json({ error: problem });
      return;
    }
    const clash = await pool.query(`SELECT 1 FROM task_teams WHERE lower(name) = lower($1) AND id <> $2`, [name, id]);
    if (clash.rowCount) {
      res.status(400).json({ error: "Another team already has that name." });
      return;
    }
  }
  const archived = req.body.archived === undefined ? team.archived : Boolean(req.body.archived);
  if (archived && !team.archived) {
    const members = await pool.query(
      `SELECT name FROM people WHERE active = TRUE AND role <> 'admin' AND $1 = ANY(teams) ORDER BY name`,
      [id]
    );
    if (members.rowCount) {
      res.status(400).json({
        error: `Move everyone off this team before archiving it (${members.rowCount} still on it: ${members.rows
          .slice(0, 5)
          .map((row) => row.name)
          .join(", ")}${members.rowCount > 5 ? ", …" : ""}).`,
      });
      return;
    }
  }
  await pool.query(`UPDATE task_teams SET name = $2, archived = $3 WHERE id = $1`, [id, name, archived]);
  res.json({ state: await readState() });
});

// Sets a team's full member list. People not listed are taken off it.
app.put("/api/teams/:id/members", async (req, res) => {
  const who = await actor(req);
  if (!canManageTeams(who)) {
    res.status(403).json({ error: "Only an admin or HR can change team members." });
    return;
  }
  const id = req.params.id;
  const current = await pool.query(`SELECT id, archived FROM task_teams WHERE id = $1`, [id]);
  const team = current.rows[0];
  if (!team) {
    res.status(404).json({ error: "Team not found." });
    return;
  }
  if (!Array.isArray(req.body.userIds)) {
    res.status(400).json({ error: "Send the list of members." });
    return;
  }
  const wanted = new Set(req.body.userIds.map((userId) => String(userId)));
  if (team.archived && wanted.size) {
    res.status(400).json({ error: "This team is archived. Restore it before adding people." });
    return;
  }
  const result = await pool.query(`SELECT user_id, name, role, active, team, teams FROM people WHERE role NOT IN ('admin', 'hr')`);
  const people = result.rows;
  const unknown = [...wanted].filter((userId) => !people.some((row) => row.user_id === userId));
  if (unknown.length) {
    res.status(400).json({ error: `These people cannot be put on a team: ${unknown.join(", ")}.` });
    return;
  }
  const changes = [];
  const stranded = [];
  for (const row of people) {
    const teams = rowTeams(row);
    const has = teams.includes(id);
    const add = wanted.has(row.user_id) && !has;
    const remove = !wanted.has(row.user_id) && has;
    if (!add && !remove) continue;
    if (add && row.active === false) continue;
    const next = add ? [...teams, id] : teams.filter((item) => item !== id);
    if (!next.length) {
      stranded.push(row.name);
      continue;
    }
    const primary = next.includes(row.team) ? row.team : next[0];
    changes.push([row.user_id, primary, next]);
  }
  if (stranded.length) {
    res.status(400).json({
      error: `Every person needs at least one team. Add these people to another team first: ${stranded.join(", ")}.`,
    });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [userId, primary, teams] of changes) {
      await client.query(`UPDATE people SET team = $2, teams = $3 WHERE user_id = $1`, [userId, primary, teams]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  res.json({ state: await readState(), changed: changes.length });
});

const isValidSheetDay = (day) => DATE_RE.test(day) && !Number.isNaN(new Date(`${day}T00:00:00`).getTime());

// Admin opens a review-date column on the sheet (from 13 Oct 2026 onward) so owners can fill it in.
app.post("/api/tasks/sheet-days", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "admin") {
    res.status(403).json({ error: "Only the admin adds columns to the sheet." });
    return;
  }
  const day = String(req.body.day || "");
  if (!isValidSheetDay(day)) {
    res.status(400).json({ error: "Pick a valid date." });
    return;
  }
  if (day < SHEET_START_DAY) {
    res.status(400).json({ error: "The task sheet starts on 13 Oct 2026." });
    return;
  }
  if (day > localDate()) {
    res.status(400).json({ error: "Columns can be today or a previous date." });
    return;
  }
  await pool.query(`INSERT INTO sheet_days (day, added_by) VALUES ($1, $2) ON CONFLICT (day) DO NOTHING`, [day, who.user_id]);
  res.json({ state: await readState() });
});

// Admin changes a review-date column from the sheet header; entries on that day move with it.
app.patch("/api/tasks/sheet-days", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "admin") {
    res.status(403).json({ error: "Only the admin can change sheet dates." });
    return;
  }
  const from = String(req.body.from || "");
  const to = String(req.body.to || "");
  if (!isValidSheetDay(from) || !isValidSheetDay(to)) {
    res.status(400).json({ error: "Pick a valid date." });
    return;
  }
  if (to < SHEET_START_DAY) {
    res.status(400).json({ error: "The task sheet starts on 13 Oct 2026." });
    return;
  }
  if (to > localDate()) {
    res.status(400).json({ error: "Columns can be today or a previous date." });
    return;
  }
  if (from === to) {
    res.json({ state: await readState() });
    return;
  }
  const source = await pool.query(`SELECT day FROM sheet_days WHERE day = $1`, [from]);
  const hasEntries = await pool.query(`SELECT 1 FROM task_comments WHERE entry_date = $1 LIMIT 1`, [from]);
  if (!source.rowCount && !hasEntries.rowCount) {
    res.status(404).json({ error: "That date column was not found." });
    return;
  }
  const target = await pool.query(`SELECT day FROM sheet_days WHERE day = $1`, [to]);
  if (target.rowCount) {
    res.status(400).json({ error: "That date column is already on the sheet." });
    return;
  }
  await pool.query(
    `UPDATE task_comments AS c
     SET entry_date = $2::date
     WHERE c.entry_date = $1::date
       AND NOT EXISTS (
         SELECT 1 FROM task_comments AS x
         WHERE x.task_id = c.task_id
           AND x.entry_date = $2::date
           AND x.kind = c.kind
           AND x.author_user_id IS NOT DISTINCT FROM c.author_user_id
       )`,
    [from, to]
  );
  await pool.query(`DELETE FROM task_comments WHERE entry_date = $1::date`, [from]);
  if (source.rowCount) {
    await pool.query(`UPDATE sheet_days SET day = $2::date WHERE day = $1::date`, [from, to]);
  } else {
    await pool.query(`INSERT INTO sheet_days (day, added_by) VALUES ($1, $2)`, [to, who.user_id]);
  }
  res.json({ state: await readState() });
});

// One sheet cell: the viewer's own entry for (task, day, kind). Saves, rewrites, or clears it.
app.put("/api/tasks/:id/cells", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role === "hr") {
    res.status(403).json({ error: "You cannot write on the task sheet." });
    return;
  }
  const kind = req.body.kind === "response" ? "response" : req.body.kind === "comment" ? "comment" : null;
  const day = String(req.body.day || "");
  const text = String(req.body.body || "").trim();
  if (!kind || !DATE_RE.test(day)) {
    res.status(400).json({ error: "Pick a valid column." });
    return;
  }
  const existing = await pool.query(`SELECT * FROM tasks WHERE id = $1`, [req.params.id]);
  const task = existing.rows[0];
  if (!task) {
    res.status(404).json({ error: "Task not found." });
    return;
  }
  if (task.status === "done") {
    res.status(400).json({ error: "This task is closed. Reopen it to write more." });
    return;
  }
  if (kind === "response" && who.user_id !== task.assignee_user_id) {
    res.status(403).json({ error: "Only the assigned person writes progress or status." });
    return;
  }
  if (kind === "comment" && !canWriteCisoComment(who)) {
    res.status(403).json({ error: "Only an admin writes CISO comments." });
    return;
  }
  const current = await pool.query(
    `SELECT id FROM task_comments
     WHERE task_id = $1 AND entry_date = $2 AND kind = $3 AND author_user_id = $4
     ORDER BY created_at DESC LIMIT 1`,
    [task.id, day, kind, who.user_id]
  );
  const cell = current.rows[0];
  if (!text) {
    if (cell) await pool.query(`DELETE FROM task_comments WHERE id = $1`, [cell.id]);
  } else if (cell) {
    await pool.query(`UPDATE task_comments SET body = $2 WHERE id = $1`, [cell.id, text]);
  } else {
    if (day > localDate()) {
      res.status(400).json({ error: "That column is in the future." });
      return;
    }
    await pool.query(
      `INSERT INTO task_comments (id, task_id, author_user_id, body, kind, entry_date) VALUES ($1,$2,$3,$4,$5,$6)`,
      [crypto.randomUUID(), task.id, who.user_id, text, kind, day]
    );
    await logActivity(task.id, who.user_id, "comment", kind);
  }
  await pool.query(`UPDATE tasks SET updated_at = NOW() WHERE id = $1`, [task.id]);
  res.json({ state: await readState() });
});

app.delete("/api/tasks/:id", async (req, res) => {
  const who = await actor(req);
  if (!who) {
    res.status(401).json({ error: "Sign in to delete a task." });
    return;
  }
  const existing = await pool.query(`SELECT id, created_by FROM tasks WHERE id = $1`, [req.params.id]);
  const task = existing.rows[0];
  if (!task) {
    res.status(404).json({ error: "Task not found." });
    return;
  }
  if (!isTaskOwner(who, task)) {
    res.status(403).json({ error: "Only an admin or the person who assigned the task can delete it." });
    return;
  }
  await pool.query(`DELETE FROM tasks WHERE id = $1`, [task.id]);
  res.json({ state: await readState() });
});

app.delete("/api/leave/:id", async (req, res) => {
  const who = await actor(req);
  if (!who || who.role !== "admin") {
    res.status(403).json({ error: "Only an admin can delete leave." });
    return;
  }
  const removed = await pool.query(`DELETE FROM leave_requests WHERE id = $1`, [req.params.id]);
  if (!removed.rowCount) {
    res.status(404).json({ error: "Leave request not found." });
    return;
  }
  res.json({ state: await readState() });
});

app.post("/api/holidays", async (req, res) => {
  const who = await actor(req);
  if (!who || (who.role !== "admin" && who.role !== "hr")) {
    res.status(403).json({ error: "Only HR or an admin can manage public holidays." });
    return;
  }
  const date = String(req.body.date || "").trim();
  const name = String(req.body.name || "").trim();
  if (!isValidDateKey(date)) {
    res.status(400).json({ error: "Enter a valid date." });
    return;
  }
  if (!name) {
    res.status(400).json({ error: "Enter a holiday name." });
    return;
  }
  await pool.query(`DELETE FROM working_days WHERE date = $1`, [date]);
  await pool.query(
    `INSERT INTO public_holidays (date, name, added_by) VALUES ($1, $2, $3)
     ON CONFLICT (date) DO UPDATE SET name = EXCLUDED.name, added_by = EXCLUDED.added_by`,
    [date, name, who.user_id]
  );
  res.json({ state: await readState() });
});

app.delete("/api/holidays/:date", async (req, res) => {
  const who = await actor(req);
  if (!who || (who.role !== "admin" && who.role !== "hr")) {
    res.status(403).json({ error: "Only HR or an admin can manage public holidays." });
    return;
  }
  const date = String(req.params.date || "").trim();
  if (!isValidDateKey(date)) {
    res.status(400).json({ error: "Enter a valid date." });
    return;
  }
  await pool.query(`DELETE FROM public_holidays WHERE date = $1`, [date]);
  res.json({ state: await readState() });
});

app.post("/api/working-days", async (req, res) => {
  const who = await actor(req);
  if (!who || (who.role !== "admin" && who.role !== "hr")) {
    res.status(403).json({ error: "Only HR or an admin can manage working days." });
    return;
  }
  const date = String(req.body.date || "").trim();
  const reason = String(req.body.reason || "").trim();
  if (!isValidDateKey(date)) {
    res.status(400).json({ error: "Enter a valid date." });
    return;
  }
  await pool.query(`DELETE FROM public_holidays WHERE date = $1`, [date]);
  await pool.query(
    `INSERT INTO working_days (date, reason, added_by) VALUES ($1, $2, $3)
     ON CONFLICT (date) DO UPDATE SET reason = EXCLUDED.reason, added_by = EXCLUDED.added_by`,
    [date, reason, who.user_id]
  );
  res.json({ state: await readState() });
});

app.delete("/api/working-days/:date", async (req, res) => {
  const who = await actor(req);
  if (!who || (who.role !== "admin" && who.role !== "hr")) {
    res.status(403).json({ error: "Only HR or an admin can manage working days." });
    return;
  }
  const date = String(req.params.date || "").trim();
  if (!isValidDateKey(date)) {
    res.status(400).json({ error: "Enter a valid date." });
    return;
  }
  await pool.query(`DELETE FROM working_days WHERE date = $1`, [date]);
  res.json({ state: await readState() });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "Database error." });
});

app.listen(PORT, () => {
  console.log(`PSS API on http://localhost:${PORT}`);
  console.log(`PostgreSQL on 127.0.0.1:${PG_PORT} database pss_portal`);
});
