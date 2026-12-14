import { useMemo, useState } from "react";
import type { FormEvent } from "react";
import { Link } from "react-router-dom";
import type { Person, Role, TeamId } from "../types";
import { AssignedTags, LateUntilCell } from "./PersonDetail";
import {
  DEFAULT_LATE_UNTIL,
  LATE_UNTIL_MAX,
  LATE_UNTIL_MIN,
  createPerson,
  deletePerson,
  formatLateUntil,
  hasCustomLateUntil,
  isPersonActive,
  personTeams,
  setCheckInTime,
  setPersonRole,
  teamName,
  togglePersonTeam,
  useDatabase,
  useSession,
  useTeams,
} from "../store";

type Filter = "all" | "admin" | "team_lead" | "officer" | "employee" | "mto" | "custom_time" | TeamId;

const ROLE_FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "admin", label: "Admin" },
  { id: "team_lead", label: "Team leads" },
  { id: "officer", label: "Officers" },
  { id: "mto", label: "MTO" },
  { id: "employee", label: "Team" },
  { id: "custom_time", label: "Custom check-in time" },
];

const initials = (name: string) => name.trim().charAt(0).toUpperCase() || "?";

const formatJoined = (value?: string) => {
  if (!value) return "—";
  return new Date(`${value}T00:00:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
};

export function UserManagement() {
  const db = useDatabase();
  const session = useSession();
  const teams = useTeams();
  const filters = [...ROLE_FILTERS, ...teams.map((team) => ({ id: team.id, label: team.name }))];
  const [selected, setSelected] = useState<string[]>([]);
  const [bulkTime, setBulkTime] = useState(DEFAULT_LATE_UNTIL);
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({
    name: "",
    username: "",
    email: "",
    password: "",
    role: "employee" as Role,
    team: "" as TeamId,
    userId: "",
    lateUntil: DEFAULT_LATE_UNTIL,
  });
  const formTeam = teams.some((team) => team.id === form.team) ? form.team : teams[0]?.id ?? "";

  const people = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return db.people
      .filter((person) => person.role !== "hr")
      .filter((person) => {
        if (filter === "officer") return person.role === "officer" || Boolean(person.officer);
        if (filter === "mto") return Boolean(person.mto);
        if (filter === "custom_time") return person.role !== "admin" && hasCustomLateUntil(person);
        if (filter === "admin" || filter === "team_lead" || filter === "employee") {
          return person.role === filter;
        }
        if (filter !== "all") return personTeams(person).includes(filter);
        return true;
      })
      .filter((person) => {
        if (!needle) return true;
        return [person.name, person.userId, person.username, person.email]
          .join(" ")
          .toLowerCase()
          .includes(needle);
      })
      .sort((a, b) => b.userId.localeCompare(a.userId));
  }, [db.people, filter, query]);

  const visiblePeople = db.people.filter((person) => person.role !== "hr");
  const counts = {
    total: visiblePeople.length,
    active: visiblePeople.filter(isPersonActive).length,
    admins: visiblePeople.filter((person) => person.role === "admin").length,
  };

  // Admins have no check-in time, so they cannot be selected.
  const selectable = people.filter((person) => person.role !== "admin");
  const selectedPeople = selectable.filter((person) => selected.includes(person.userId));
  const allSelected = selectable.length > 0 && selectedPeople.length === selectable.length;
  const toggleAll = (on: boolean) => {
    const ids = selectable.map((person) => person.userId);
    setSelected((current) => (on ? [...new Set([...current, ...ids])] : current.filter((id) => !ids.includes(id))));
  };
  const applyBulk = (value: string) => {
    const ids = selectedPeople.map((person) => person.userId);
    void run(async () => {
      await setCheckInTime(ids, value);
      setNotice(`Check-in time set to ${formatLateUntil(value)} for ${ids.length} ${ids.length === 1 ? "person" : "people"}.`);
      setSelected([]);
    });
  };

  const run = async (action: () => Promise<void>) => {
    try {
      setError("");
      setNotice("");
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update this person.");
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await createPerson({
        ...form,
        team: form.role === "admin" ? null : formTeam,
        lateUntil: form.role === "admin" ? undefined : form.lateUntil,
      });
      setForm({ ...form, name: "", username: "", email: "", password: "", userId: "", lateUntil: DEFAULT_LATE_UNTIL });
      setShowForm(false);
    });
  };

  return (
    <section className="manage">
      <div className="manage-head">
        <div>
          <h1>User management</h1>
          <p className="muted">
            {counts.total} total · {counts.active} active · {counts.admins} admins
          </p>
        </div>
        <button className="btn" onClick={() => setShowForm((open) => !open)}>
          New user
        </button>
      </div>

      {showForm ? (
        <form className="card" onSubmit={submit}>
          <h2>New user</h2>
          <div className="row" style={{ marginTop: 12 }}>
            <label>
              Name
              <input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required />
            </label>
            <label>
              Username
              <input
                value={form.username}
                onChange={(event) => setForm({ ...form, username: event.target.value })}
                required
              />
            </label>
            <label>
              Email
              <input
                type="email"
                value={form.email}
                onChange={(event) => setForm({ ...form, email: event.target.value })}
                required
              />
            </label>
            <label>
              Password
              <input
                type="password"
                value={form.password}
                onChange={(event) => setForm({ ...form, password: event.target.value })}
                required
              />
            </label>
            <label>
              User ID
              <input
                value={form.userId}
                placeholder="PSS002"
                onChange={(event) => setForm({ ...form, userId: event.target.value })}
              />
            </label>
            <label>
              Role
              <select
                value={form.role}
                onChange={(event) => setForm({ ...form, role: event.target.value as Role })}
              >
                <option value="employee">Team</option>
                <option value="officer">Officer</option>
                <option value="team_lead">Team lead</option>
                <option value="admin">Admin</option>
              </select>
            </label>
            {form.role !== "admin" ? (
              <label>
                Team
                <select
                  value={formTeam}
                  onChange={(event) => setForm({ ...form, team: event.target.value as TeamId })}
                >
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {form.role !== "admin" ? (
              <label>
                Late after
                <input
                  type="time"
                  min={LATE_UNTIL_MIN}
                  max={LATE_UNTIL_MAX}
                  value={form.lateUntil}
                  onChange={(event) => setForm({ ...form, lateUntil: event.target.value })}
                  required
                />
              </label>
            ) : null}
            <button className="btn" type="submit">
              Create account
            </button>
          </div>
        </form>
      ) : null}

      <div className="toolbar">
        <input
          className="search"
          placeholder="Search by name, ID, username, or email..."
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="filters">
          {filters.map((item) => (
            <button
              key={item.id}
              className={filter === item.id ? "chip on" : "chip"}
              onClick={() => setFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {selectable.length ? (
        <div className="bulk-bar card">
          <strong>
            {selectedPeople.length ? `${selectedPeople.length} selected` : "Select people to change their check-in time"}
          </strong>
          <label>
            Late after
            <input
              type="time"
              min={LATE_UNTIL_MIN}
              max={LATE_UNTIL_MAX}
              value={bulkTime}
              onChange={(event) => setBulkTime(event.target.value)}
            />
          </label>
          <button className="btn" type="button" disabled={!selectedPeople.length || !bulkTime} onClick={() => applyBulk(bulkTime)}>
            Set check-in time
          </button>
          <button
            className="btn secondary"
            type="button"
            disabled={!selectedPeople.length}
            onClick={() => applyBulk(DEFAULT_LATE_UNTIL)}
          >
            Reset to {formatLateUntil(DEFAULT_LATE_UNTIL)}
          </button>
          {selectedPeople.length ? (
            <button className="text-btn" type="button" onClick={() => setSelected([])}>
              Clear selection
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="table-card">
        <table>
          <thead>
            <tr>
              <th className="select-col">
                <input
                  type="checkbox"
                  aria-label="Select everyone in this view"
                  checked={allSelected}
                  disabled={!selectable.length}
                  onChange={(event) => toggleAll(event.target.checked)}
                />
              </th>
              <th>User</th>
              <th>ID no</th>
              <th>Username</th>
              <th>Email</th>
              <th>Role</th>
              <th>Teams</th>
              <th>Late after</th>
              <th>Joined</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {people.length === 0 ? (
              <tr>
                <td colSpan={10}>No people match this view.</td>
              </tr>
            ) : (
              people.map((person) => (
                <UserRow
                  key={person.userId}
                  person={person}
                  teamList={teams}
                  self={session?.userId === person.userId}
                  checked={selected.includes(person.userId)}
                  onCheck={(on) =>
                    setSelected((current) =>
                      on ? [...current, person.userId] : current.filter((id) => id !== person.userId)
                    )
                  }
                  onLateUntil={(value) => void run(() => setCheckInTime([person.userId], value))}
                  onRole={(role) => void run(() => setPersonRole(person.userId, role))}
                  onTeam={(team) => void run(() => togglePersonTeam(person.userId, team))}
                  onDelete={() => {
                    if (
                      confirm(
                        `Permanently delete ${person.name}? Their account, attendance, and leave records will be removed from PostgreSQL.`
                      )
                    ) {
                      void run(() => deletePerson(person.userId));
                    }
                  }}
                />
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function UserRow({
  person,
  teamList,
  self,
  checked,
  onCheck,
  onLateUntil,
  onRole,
  onTeam,
  onDelete,
}: {
  person: Person;
  teamList: { id: string; name: string }[];
  self: boolean;
  checked: boolean;
  onCheck: (on: boolean) => void;
  onLateUntil: (value: string) => void;
  onRole: (role: Role) => void;
  onTeam: (team: TeamId) => void;
  onDelete: () => void;
}) {
  const teams = personTeams(person);

  return (
    <tr>
      <td className="select-col">
        {person.role === "admin" ? null : (
          <input
            type="checkbox"
            aria-label={`Select ${person.name}`}
            checked={checked}
            onChange={(event) => onCheck(event.target.checked)}
          />
        )}
      </td>
      <td>
        <div className="user-cell">
          <span className="avatar">{initials(person.name)}</span>
          <div>
            <Link className="name-btn" to={`/users/${person.userId}`}>
              {person.name}
            </Link>
            <AssignedTags person={person} showToday={false} />
          </div>
        </div>
      </td>
      <td>{person.userId}</td>
      <td>{person.username}</td>
      <td>{person.email}</td>
      <td>
        <div className="role-picks">
        <select value={person.role} onChange={(event) => onRole(event.target.value as Role)}>
          <option value="employee">Team</option>
          <option value="officer">Officer</option>
          <option value="team_lead">Team lead</option>
          <option value="admin">Admin</option>
        </select>
        </div>
      </td>
      <td>
        {person.role === "admin" ? (
          "—"
        ) : (
          <div className="domain-list">
            {teams.map((id) => (
              <span key={id} className="domain on team-chip">
                {teamName(id)}
                {teams.length > 1 ? (
                  <button
                    type="button"
                    className="team-chip-remove"
                    onClick={() => onTeam(id)}
                    title={`Remove from ${teamName(id)}`}
                    aria-label={`Remove ${person.name} from ${teamName(id)}`}
                  >
                    ×
                  </button>
                ) : null}
              </span>
            ))}
            {teams.length === 0 ? <span className="muted">No team</span> : null}
            {teamList.some((team) => !teams.includes(team.id)) ? (
              <select
                className="team-add"
                value=""
                aria-label={`Add ${person.name} to a team`}
                onChange={(event) => {
                  if (event.target.value) onTeam(event.target.value);
                }}
              >
                <option value="">+ Add team</option>
                {teamList
                  .filter((team) => !teams.includes(team.id))
                  .map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
              </select>
            ) : null}
          </div>
        )}
      </td>
      <td>{person.role === "admin" ? "—" : <LateUntilCell person={person} onSave={onLateUntil} />}</td>
      <td>{formatJoined(person.joined)}</td>
      <td>
        <div className="row">
          {self ? (
            <span className="muted">You</span>
          ) : (
            <>
              <button className="text-btn danger" onClick={onDelete}>
                Delete permanently
              </button>
            </>
          )}
        </div>
      </td>
    </tr>
  );
}

