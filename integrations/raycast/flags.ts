// Print `todos add` arguments for one capture line, NUL-separated, using the dashboard's quick-add parser.
import { openDb } from "../../src/db.ts";
import { listProjects } from "../../src/projects.ts";
import { parseQuickAdd } from "../../src/quickadd.ts";

const q = parseQuickAdd(process.argv[2] ?? "", new Date(), listProjects(openDb()).filter((p) => !p.archived));
if (!q.title) process.exit(1);
const args = [q.title];
if (q.project) args.push("--project", q.project);
for (const t of q.tags) args.push("--tag", t);
if (q.due_at) args.push("--due", q.due_at);
if (q.remind_at) args.push("--remind", q.remind_at);
if (q.every_minutes) args.push("--every", `${q.every_minutes}m`);
if (q.link) args.push("--link", q.link);
process.stdout.write(args.map((a) => `${a}\0`).join(""));
