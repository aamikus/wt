import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PluginEnvironmentProviderCreateContext, PluginEnvironmentProviderCreateResult } from "@get-bb/plugin-sdk/environment-provider";
import { z } from "zod";
import { hostContract } from "./contract.js";

// what bb sends its default kind of folder: the base to branch from, and other folders to branch too
const inputs = z
  .object({
    branch: z
      .discriminatedUnion("kind", [z.object({ kind: z.literal("default") }).strict(), z.object({ kind: z.literal("named"), name: z.string().min(1) }).strict()])
      .default({ kind: "default" }),
    folders: z.array(z.string()).max(0, "wt branches the project's own repository only").default([]),
  })
  .strict()
  .default({ branch: { kind: "default" }, folders: [] });

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    command: { type: "string", label: "wt command, as a full path when bb does not find it", default: "wt" },
  });
  const machine = bb.hosts.experimental_client({ contract: hostContract });

  async function create(c: PluginEnvironmentProviderCreateContext<{ gitCheckout: true }, typeof inputs>): Promise<PluginEnvironmentProviderCreateResult> {
    // the worktree's folder is named after its branch, so the thread's title has to settle first
    const name = await c.branchName();
    c.report.step(`wt: creating worktree ${name}`);
    // read at each call, so a changed setting needs no reload
    const { command } = await settings.get();
    const made = await machine.call("create", { command, repo: c.projectCheckout.path, name }, { hostId: c.host.id, signal: c.signal });
    if (made.log) c.report.log(made.log);
    if (!made.path) return { status: "failed", message: made.log || "wt made no worktree" };
    return { status: "created", path: made.path, ownsPath: true, ...(made.base ? { mergeBaseBranch: made.base } : {}) };
  }

  bb.experimental_environments.register({
    apiVersion: 2,
    // bb starts every thread that names no other kind of folder in this one
    id: "git-worktree",
    displayName: "wt worktree",
    description: "A git worktree that wt makes, sets up and removes.",
    icon: "FolderGit",
    requires: { gitCheckout: true },
    inputs,
    create,
    // wt checks the thread's branch out again
    restore: create,
    async remove({ hostId, path, report, signal }) {
      if (!hostId || !path) return { status: "removed" };
      const { command } = await settings.get();
      const gone = await machine.call("remove", { command, path }, { hostId, signal });
      // wt keeps a worktree with uncommitted work, and `wt clean` takes it later
      if (!gone.removed) report.log(`wt kept ${path}: ${gone.log}`);
      return { status: "removed" };
    },
  });
}
