// Every test run gets its own data home, so no test reads or writes a real one.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TODOS_HOME = mkdtempSync(join(tmpdir(), "todos-test-home-"));
delete process.env.TODOS_DB;
