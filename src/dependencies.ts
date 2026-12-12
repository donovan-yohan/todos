import type { Database } from "bun:sqlite";
import type { Todo } from "./db.ts";

export type Dependencies = Pick<Todo, "blocked_by" | "blocks" | "is_blocked">;
// Apply removals first so one edit can reverse a dependency.
const operations = ["remove_blocked_by", "remove_blocks", "blocked_by", "blocks"] as const;
export type DependencyChanges = Partial<Record<typeof operations[number], string[]>>;

export function readDependencies(db: Database) {
  const byId = new Map<string, Dependencies>();
  function entry(id: string): Dependencies {
    if (!byId.has(id)) byId.set(id, { blocked_by: [], blocks: [], is_blocked: false });
    return byId.get(id)!;
  }
  const edges = db.query(`
    SELECT blocker, blocked, a.status IN ('open', 'in_progress') AND b.status IN ('open', 'in_progress') AS active
    FROM todo_dependencies d JOIN todos a ON a.id = d.blocker JOIN todos b ON b.id = d.blocked
    ORDER BY d.rowid`).all() as { blocker: string; blocked: string; active: number }[];
  for (const { blocker, blocked, active } of edges) {
    entry(blocker).blocks.push(blocked);
    entry(blocked).blocked_by.push(blocker);
    if (active) entry(blocked).is_blocked = true;
  }
  return entry;
}

/** Apply individual edits inside the todo write transaction, so concurrent links survive. */
export function changeDependencies(db: Database, id: string, changes: DependencyChanges) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)
    || Object.keys(changes).some((key) => !operations.some((op) => op === key))) throw new Error("Invalid dependencies");
  for (const key of operations) {
    const ids = changes[key];
    if (ids === undefined) continue;
    if (!Array.isArray(ids)) throw new Error(`${key} must be a list of todo IDs`);
    for (const other of ids) {
      if (typeof other !== "string" || !other.trim()) throw new Error("Expected a todo ID");
      if (id === other) throw new Error("A todo cannot block itself");
      if (!db.query("SELECT 1 FROM todos WHERE id = ?").get(other)) throw new Error(`No todo ${other}`);
      const [blocker, blocked] = key.endsWith("blocked_by") ? [other, id] : [id, other];
      if (key.startsWith("remove_")) {
        db.query("DELETE FROM todo_dependencies WHERE blocker = ? AND blocked = ?").run(blocker, blocked);
        continue;
      }
      // Adding A -> B would close a cycle if B already leads to A.
      const cycle = db.query(`
        WITH RECURSIVE downstream(id) AS (
          SELECT blocked FROM todo_dependencies WHERE blocker = ?
          UNION SELECT d.blocked FROM todo_dependencies d JOIN downstream ON d.blocker = downstream.id
        ) SELECT 1 FROM downstream WHERE id = ?`).get(blocked, blocker);
      if (cycle) throw new Error(`Dependency on ${blocker} would create a cycle`);
      db.query("INSERT OR IGNORE INTO todo_dependencies (blocker, blocked) VALUES (?, ?)").run(blocker, blocked);
    }
  }
}
