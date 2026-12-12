import { $ } from "bun";

export async function macNotify(title: string, body: string): Promise<void> {
  const safeTitle = title.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const safeBody = body.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  await $`osascript -e ${`display notification "${safeBody}" with title "${safeTitle}"`}`.quiet().nothrow();
}
