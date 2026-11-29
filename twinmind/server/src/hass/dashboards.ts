import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { HassClient } from "./client.js";
import type { HaTool, ToolEnv } from "./tools.js";

/**
 * Dashboards are saved as one whole configuration (often 100 KB and more): too big for an
 * assistant to read through a tool result or to repeat character for character as a tool
 * argument. So they go through a file in /config: export it, edit only what changes with the
 * normal file tools, save it back.
 */

const MAX_BYTES = 5 * 1024 * 1024;
const DIR = [".twinmind", "dashboards"];
const dashboardArg = z
  .string()
  .regex(/^[a-z0-9_-]{1,64}$/, "a dashboard url_path such as 'dashboard-home', or 'lovelace' for the default one")
  .default("lovelace");

/** url_path for Home Assistant: the default dashboard has none. */
const urlPath = (name: string) => (name === "lovelace" ? null : name);

const hashOf = (config: unknown) => createHash("sha256").update(JSON.stringify(config)).digest("hex");

/**
 * The folder for dashboard files, refusing symlinks anywhere below /config: an assistant
 * could otherwise point it (or a file in it) at another file and have Twinmind write there.
 */
async function dashboardDir(env: ToolEnv): Promise<string> {
  if (!env.workDir) throw new Error("No working directory configured.");
  let dir = env.workDir;
  for (const part of DIR) {
    dir = path.join(dir, part);
    const st = await fs.lstat(dir).catch(() => null);
    if (!st) await fs.mkdir(dir, { mode: 0o700 });
    else if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} must be a plain folder.`);
  }
  return dir;
}

async function plainFile(file: string): Promise<boolean> {
  const st = await fs.lstat(file).catch(() => null);
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error(`${file} must be a plain file.`);
  return !!st;
}

/** Write without following a symlink: a new file renamed over the old name. */
async function writeAtomic(file: string, text: string) {
  await plainFile(file);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(tmp, text, { flag: "wx", mode: 0o600 });
  await fs.rename(tmp, file);
}

/** The dashboard's saved configuration, or null if it has none yet (a new dashboard). */
async function current(ha: HassClient, name: string): Promise<any> {
  const url = urlPath(name);
  try {
    return await ha.command("lovelace/config", url ? { url_path: url } : {});
  } catch (e: any) {
    if (e?.code === "config_not_found") return null;
    throw e;
  }
}

/** What a save changes, view by view, for the approval card. */
export function changes(before: any, after: any): string[] {
  const label = (v: any, i: number) => `"${v?.title ?? v?.path ?? `view ${i + 1}`}"`;
  const a: any[] = Array.isArray(before?.views) ? before.views : [];
  const b: any[] = Array.isArray(after?.views) ? after.views : [];
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i >= a.length) out.push(`new view ${label(b[i], i)}`);
    else if (i >= b.length) out.push(`removed view ${label(a[i], i)}`);
    else if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) out.push(`changed view ${label(b[i], i)}`);
  }
  const { views: _a, ...restA } = before ?? {};
  const { views: _b, ...restB } = after ?? {};
  if (JSON.stringify(restA) !== JSON.stringify(restB)) out.push("changed dashboard settings");
  return out.length ? out : ["no changes"];
}

function outline(config: any) {
  const views: any[] = Array.isArray(config?.views) ? config.views : [];
  return views.map((v, i) => ({ index: i, title: v?.title ?? v?.path ?? `view ${i}`, path: v?.path, cards: Array.isArray(v?.cards) ? v.cards.length : undefined, sections: Array.isArray(v?.sections) ? v.sections.length : undefined }));
}

export const DASHBOARD_TOOLS: HaTool<any>[] = [
  {
    name: "ha_export_dashboard",
    title: "Export dashboard to a file",
    description:
      "Write a storage-mode dashboard's whole configuration as formatted JSON to /config/.twinmind/dashboards/<dashboard>.json and return its outline. Use this instead of lovelace/config for anything but small dashboards: edit only the parts that change in that file with your file tools, then call ha_save_dashboard. Exporting again overwrites the file.",
    readOnly: true,
    input: { dashboard: dashboardArg },
    summary: (a) => `export dashboard ${a.dashboard ?? "lovelace"}`,
    async run(ha, a, env) {
      const name: string = (a as any).dashboard ?? "lovelace";
      const config = await current(ha, name);
      const dir = await dashboardDir(env);
      const file = path.join(dir, `${name}.json`);
      // A new dashboard has no configuration yet: start from an empty one.
      const text = JSON.stringify(config ?? { views: [] }, null, 2) + "\n";
      await writeAtomic(file, text);
      // What was exported: saving refuses to overwrite changes made in Home Assistant since.
      await writeAtomic(path.join(dir, `${name}.base`), hashOf(config) + "\n");
      return { file, bytes: Buffer.byteLength(text), views: outline(config), next: `Edit ${file}, then call ha_save_dashboard with dashboard "${name}".` };
    },
  },
  {
    name: "ha_save_dashboard",
    title: "Save dashboard from its file",
    description:
      "Save /config/.twinmind/dashboards/<dashboard>.json (written by ha_export_dashboard, then edited) as the dashboard's configuration. Refuses if the dashboard was changed in Home Assistant after the export, unless force is true (that would discard those changes).",
    readOnly: false,
    input: { dashboard: dashboardArg, force: z.boolean().default(false) },
    summary: (a) => `save dashboard ${a.dashboard ?? "lovelace"} from its file${a.force ? " (overwriting changes made since the export)" : ""}`,
    // Read and check the file before the user is asked, show what changes, and save exactly that.
    async prepare(ha, a, env) {
      const name: string = (a as any).dashboard ?? "lovelace";
      const dir = await dashboardDir(env);
      const file = path.join(dir, `${name}.json`);
      if (!(await plainFile(file))) throw new Error(`${file} does not exist. Call ha_export_dashboard first.`);
      // Opened without following a symlink, so it cannot be swapped for one after the check.
      const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => {
        throw new Error(`${file} must be a plain file.`);
      });
      let raw: string;
      try {
        const st = await handle.stat();
        if (!st.isFile()) throw new Error(`${file} must be a plain file.`);
        if (st.size > MAX_BYTES) throw new Error(`${file} is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
        raw = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
      let config: any;
      try {
        config = JSON.parse(raw);
      } catch (e: any) {
        // Position only: the message can quote the file's content.
        const at = /position (\d+)/.exec(String(e?.message))?.[1];
        throw new Error(`${file} is not valid JSON${at ? ` (near character ${at})` : ""}. Fix it and save again.`);
      }
      if (!config || typeof config !== "object" || Array.isArray(config) || (!Array.isArray(config.views) && !config.strategy))
        throw new Error("The file must hold a dashboard configuration: an object with a views list (or a strategy).");
      const now = await current(ha, name);
      const base = (await fs.readFile(path.join(dir, `${name}.base`), "utf8").catch(() => "")).trim();
      if (!(a as any).force && (!base || base !== hashOf(now)))
        throw new Error(
          "The dashboard was changed in Home Assistant after the export (or was never exported). Export it again and redo the edit, or save with force: true to overwrite those changes.",
        );
      return { preview: changes(now, config), data: { name, dir, config, seen: hashOf(now), force: !!(a as any).force } };
    },
    async run(ha, _a, _env, prepared) {
      const { name, dir, config, seen, force } = prepared as { name: string; dir: string; config: any; seen: string; force: boolean };
      // The user may have changed the dashboard while the approval was pending.
      if (!force && hashOf(await current(ha, name)) !== seen)
        throw new Error("The dashboard was changed in Home Assistant while waiting for approval. Export it again and redo the edit.");
      const url = urlPath(name);
      await ha.command("lovelace/config/save", { ...(url ? { url_path: url } : {}), config });
      // Remember the configuration as Home Assistant now has it (it may store it slightly
      // differently from what was sent), so the next save is not refused by mistake.
      await writeAtomic(path.join(dir, `${name}.base`), hashOf(await current(ha, name)) + "\n");
      return { saved: true, dashboard: name, views: outline(config) };
    },
  },
];
