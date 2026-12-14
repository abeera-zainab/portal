import { useMemo, useState } from "react";
import type { FormEvent } from "react";
import { Link } from "react-router-dom";
import type { Person, TaskTeam } from "../types";
import {
  allTeams,
  attendanceHref,
  attendanceStatus,
  canManageTeams,
  createTeam,
  dayStatusClass,
  dayStatusLabel,
  formatLateUntil,
  hasCustomLateUntil,
  isPersonActive,
  lateUntilOf,
  personTeams,
  setTeamMembers,
  teamMembers,
  teamName,
  todayKey,
  updateTeam,
  useDatabase,
  useSession,
} from "../store";

/** People who can be on a team: everyone except admin and HR accounts. */
const isTeamEligible = (person: Person) => person.role !== "admin" && person.role !== "hr";

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/**
 * Teams page for admin and HR: create teams, rename or archive them, set who is on each,
 * and see today's attendance for every member.
 */
export function TeamManagement() {
  const db = useDatabase();
  const session = useSession();
  const canManage = canManageTeams(session);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  const teams = allTeams(db);
  const live = teams.filter((team) => !team.archived);
  const archived = teams.filter((team) => team.archived);
  const staff = db.people.filter(isTeamEligible);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      setError("");
      await createTeam(name.trim());
      setNotice(`Team "${name.trim()}" created. Add members to it below.`);
      setName("");
    } catch (err) {
      setNotice("");
      setError(errorText(err, "Could not create the team."));
    }
  };

  return (
    <section className="manage">
      <div className="manage-head">
        <div>
          <h1>Teams</h1>
          <p className="muted">
            {live.length} teams · {staff.filter(isPersonActive).length} active people. Each person is late after their own
            check-in time (default {formatLateUntil("09:30")}).
          </p>
        </div>
      </div>

      {canManage ? (
        <form className="card team-create" onSubmit={submit}>
          <label>
            New team name
            <input
              value={name}
              maxLength={60}
              placeholder="e.g. Red Team"
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>
          <button className="btn" type="submit" disabled={name.trim().length < 2}>
            Create team
          </button>
        </form>
      ) : null}

      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {live.map((team) => (
        <TeamCard key={team.id} team={team} people={db.people} canManage={canManage} />
      ))}

      {archived.length ? (
        <section className="card">
          <div className="card-title">
            <h2>Archived teams</h2>
            <button type="button" className="text-btn" onClick={() => setShowArchived((open) => !open)}>
              {showArchived ? "Hide" : `Show ${archived.length}`}
            </button>
          </div>
          {showArchived ? (
            <ul className="team-archived">
              {archived.map((team) => (
                <li key={team.id}>
                  <span>{team.name}</span>
                  {canManage ? (
                    <button
                      type="button"
                      className="btn secondary"
                      onClick={() =>
                        void updateTeam(team.id, { archived: false }).catch((err) =>
                          setError(errorText(err, "Could not restore the team."))
                        )
                      }
                    >
                      Restore
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}

function TeamCard({ team, people, canManage }: { team: TaskTeam; people: Person[]; canManage: boolean }) {
  const db = useDatabase();
  const session = useSession();
  const [mode, setMode] = useState<"view" | "members" | "rename">("view");
  const [rename, setRename] = useState(team.name);
  const [error, setError] = useState("");
  const members = teamMembers(team.id, people.filter(isTeamEligible)).sort((a, b) => a.name.localeCompare(b.name));

  const run = async (action: () => Promise<void>, fallback: string) => {
    try {
      setError("");
      await action();
      return true;
    } catch (err) {
      setError(errorText(err, fallback));
      return false;
    }
  };

  const personHref = (person: Person) =>
    session?.role === "admin" ? `/users/${person.userId}` : attendanceHref(person.userId, "teams");

  return (
    <article className="card team-card">
      <div className="card-title">
        {mode === "rename" ? (
          <form
            className="row"
            onSubmit={(event) => {
              event.preventDefault();
              void run(() => updateTeam(team.id, { name: rename.trim() }), "Could not rename the team.").then((ok) => {
                if (ok) setMode("view");
              });
            }}
          >
            <input value={rename} maxLength={60} onChange={(event) => setRename(event.target.value)} autoFocus required />
            <button className="btn" type="submit" disabled={rename.trim().length < 2}>
              Save
            </button>
            <button className="btn secondary" type="button" onClick={() => setMode("view")}>
              Cancel
            </button>
          </form>
        ) : (
          <h2>
            {team.name} <span className="muted team-count">· {members.length} {members.length === 1 ? "member" : "members"}</span>
          </h2>
        )}
        {canManage && mode === "view" ? (
          <div className="row">
            <button className="btn" type="button" onClick={() => setMode("members")}>
              Manage members
            </button>
            <button
              className="btn secondary"
              type="button"
              onClick={() => {
                setRename(team.name);
                setMode("rename");
              }}
            >
              Rename
            </button>
            <button
              className="btn secondary"
              type="button"
              disabled={members.some(isPersonActive)}
              title={members.some(isPersonActive) ? "Move everyone off this team before archiving it." : "Archive this team"}
              onClick={() => {
                if (confirm(`Archive ${team.name}? It will no longer appear in team lists. You can restore it later.`)) {
                  void run(() => updateTeam(team.id, { archived: true }), "Could not archive the team.");
                }
              }}
            >
              Archive
            </button>
          </div>
        ) : null}
      </div>

      {error ? <p className="error">{error}</p> : null}

      {mode === "members" ? (
        <MemberEditor
          team={team}
          people={people}
          onCancel={() => setMode("view")}
          onSave={(userIds) =>
            void run(() => setTeamMembers(team.id, userIds), "Could not update the members.").then((ok) => {
              if (ok) setMode("view");
            })
          }
        />
      ) : (
        <table>
          <thead>
            <tr>
              <th>Person</th>
              <th>User ID</th>
              <th>Other teams</th>
              <th>Late after</th>
              <th>Today</th>
            </tr>
          </thead>
          <tbody>
            {members.length === 0 ? (
              <tr>
                <td colSpan={5}>No one is on this team yet.</td>
              </tr>
            ) : (
              members.map((person) => {
                const beforeJoin = Boolean(person.joined && todayKey() < person.joined);
                const status = attendanceStatus(
                  person.userId,
                  db.attendance,
                  db.leave,
                  new Date(),
                  lateUntilOf(person),
                  db.publicHolidays,
                  db.workingDays
                );
                const others = personTeams(person).filter((id) => id !== team.id);
                return (
                  <tr key={person.userId} className={isPersonActive(person) ? undefined : "muted"}>
                    <td>
                      <Link className="name-btn" to={personHref(person)}>
                        {person.name}
                      </Link>
                      {isPersonActive(person) ? null : <span className="muted"> (inactive)</span>}
                    </td>
                    <td>{person.userId}</td>
                    <td>{others.length ? others.map((id) => teamName(id)).join(", ") : "—"}</td>
                    <td>
                      {formatLateUntil(lateUntilOf(person))}
                      {hasCustomLateUntil(person) ? <span className="badge late team-custom">Custom</span> : null}
                    </td>
                    <td>
                      {beforeJoin ? (
                        <span className="muted">Not joined</span>
                      ) : status === "weekend" ? (
                        "—"
                      ) : (
                        <span className={dayStatusClass(status)}>{dayStatusLabel(status, "Absent")}</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      )}
    </article>
  );
}

function MemberEditor({
  team,
  people,
  onSave,
  onCancel,
}: {
  team: TaskTeam;
  people: Person[];
  onSave: (userIds: string[]) => void;
  onCancel: () => void;
}) {
  const current = useMemo(() => teamMembers(team.id, people.filter(isTeamEligible)).map((person) => person.userId), [team.id, people]);
  const [picked, setPicked] = useState<string[]>(current);
  const [query, setQuery] = useState("");

  const candidates = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return people
      .filter(isTeamEligible)
      .filter((person) => isPersonActive(person) || current.includes(person.userId))
      .filter((person) => !needle || [person.name, person.userId, person.username].join(" ").toLowerCase().includes(needle))
      .sort((a, b) => {
        const left = current.includes(a.userId) ? 0 : 1;
        const right = current.includes(b.userId) ? 0 : 1;
        return left - right || a.name.localeCompare(b.name);
      });
  }, [people, query, current]);

  const added = picked.filter((id) => !current.includes(id)).length;
  const removed = current.filter((id) => !picked.includes(id)).length;

  return (
    <div className="member-editor">
      <input
        className="search"
        placeholder="Search people by name, ID, or username..."
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <ul className="member-list">
        {candidates.map((person) => {
          const on = picked.includes(person.userId);
          const others = personTeams(person).filter((id) => id !== team.id);
          // Taking someone off their only team would leave them with none, which the server refuses.
          const locked = on && current.includes(person.userId) && others.length === 0;
          return (
            <li key={person.userId}>
              <label title={locked ? "This is their only team. Add them to another team first." : undefined}>
                <input
                  type="checkbox"
                  checked={on}
                  disabled={locked}
                  onChange={(event) =>
                    setPicked((list) =>
                      event.target.checked ? [...list, person.userId] : list.filter((id) => id !== person.userId)
                    )
                  }
                />
                <span className="member-name">
                  {person.name} <span className="muted">· {person.userId}</span>
                </span>
                <span className="member-teams">
                  {others.map((id) => (
                    <span key={id} className="domain">
                      {teamName(id)}
                    </span>
                  ))}
                  {locked ? <span className="muted">only team</span> : null}
                </span>
              </label>
            </li>
          );
        })}
        {candidates.length === 0 ? <li className="muted">No people match.</li> : null}
      </ul>
      <div className="row">
        <button className="btn" type="button" disabled={!added && !removed} onClick={() => onSave(picked)}>
          Save members{added || removed ? ` (+${added} / −${removed})` : ""}
        </button>
        <button className="btn secondary" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
