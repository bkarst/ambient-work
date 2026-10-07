"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ZodError } from "zod";
import type { FormState } from "@/components/settings-form";
import { addRepo, attribute, createPerson, createRouterKey, createTeam, removeMember, removeRepo, revokeHookToken, revokeRouterKey, setMember, SettingsError, updatePerson, updateTeam } from "@/lib/settings-mutations";
import { AccessError, getViewer, type Viewer } from "@/lib/viewer";

// Every action re-reads the viewer and the mutation re-checks their rights: Server Functions are
// reachable by direct POST, not only through these forms. What can go wrong in ordinary use (a
// taken key prefix, a bad pattern, no permission) comes back as a message beside the form.

async function run(work: (viewer: Viewer) => Promise<string | void>): Promise<FormState> {
  try {
    const message = await work(await getViewer());
    revalidatePath("/", "layout");
    return { ok: true, message: message ?? "Saved" };
  } catch (err) {
    if (err instanceof AccessError || err instanceof SettingsError) return { ok: false, message: err.message };
    if (err instanceof ZodError) return { ok: false, message: err.issues[0]?.message ?? "Check the form" };
    throw err;
  }
}

const text = (form: FormData, name: string) => String(form.get(name) ?? "").trim();
const lines = (form: FormData, name: string) => text(form, name).split("\n").map((l) => l.trim()).filter(Boolean);

export async function createTeamAction(_prev: FormState, form: FormData): Promise<FormState> {
  let prefix = "";
  const state = await run(async (v) => {
    prefix = await createTeam(v, { name: text(form, "name"), keyPrefix: text(form, "keyPrefix"), litellmTeamId: text(form, "litellmTeamId") });
  });
  if (state.ok) redirect(`/settings/teams/${prefix}`);
  return state;
}

export async function updateTeamAction(teamId: string, _prev: FormState, form: FormData): Promise<FormState> {
  return run((v) =>
    updateTeam(v, teamId, {
      name: text(form, "name"),
      litellmTeamId: text(form, "litellmTeamId"),
      promptVisibility: text(form, "promptVisibility") as "summaries" | "owner" | "team",
      completedOn: text(form, "completedOn") as "pr_opened" | "pr_merged",
      partialTestsReachTested: form.get("partialTestsReachTested") === "on",
      testCommands: lines(form, "testCommands"),
      deployCommands: lines(form, "deployCommands"),
    }),
  );
}

export async function addRepoAction(teamId: string, _prev: FormState, form: FormData): Promise<FormState> {
  return run(async (v) => {
    await addRepo(v, teamId, text(form, "repo"));
    return "Mapped";
  });
}

export async function removeRepoAction(teamId: string, repo: string): Promise<FormState> {
  return run(async (v) => {
    await removeRepo(v, teamId, repo);
    return "Removed";
  });
}

export async function setMemberAction(teamId: string, _prev: FormState, form: FormData): Promise<FormState> {
  return run((v) => setMember(v, teamId, { userId: text(form, "userId"), role: text(form, "role") as "admin" | "member" | "viewer" }));
}

/** Creates a router key and hands it back once, with the install line that uses it. */
export async function createRouterKeyAction(installLine: string, _prev: FormState, form: FormData): Promise<FormState> {
  const state = await run(async (v) => {
    const key = await createRouterKey(v, { label: text(form, "label") });
    return key;
  });
  if (!state.ok) return state;
  return { ok: true, message: "Copy it now: it is not shown again.", secret: `${installLine} --key ${state.message}` };
}

export async function revokeRouterKeyAction(keyId: string): Promise<FormState> {
  return run(async (v) => {
    await revokeRouterKey(v, keyId);
    return "Revoked";
  });
}

export async function revokeHookTokenAction(tokenId: string): Promise<FormState> {
  return run(async (v) => {
    await revokeHookToken(v, tokenId);
    return "Revoked";
  });
}

export async function removeMemberAction(teamId: string, userId: string): Promise<FormState> {
  return run(async (v) => {
    await removeMember(v, teamId, userId);
    return "Removed";
  });
}

export async function createPersonAction(_prev: FormState, form: FormData): Promise<FormState> {
  return run(async (v) => {
    await createPerson(v, { name: text(form, "name"), email: text(form, "email"), litellmUserId: text(form, "litellmUserId"), defaultTeamId: text(form, "defaultTeamId") || null });
    return "Added";
  });
}

export async function updatePersonAction(userId: string, _prev: FormState, form: FormData): Promise<FormState> {
  return run((v) =>
    updatePerson(v, userId, {
      name: text(form, "name"),
      litellmUserId: text(form, "litellmUserId"),
      orgRole: (text(form, "orgRole") || null) as "owner" | "admin" | "viewer" | null,
      disabled: form.get("disabled") === "on",
    }),
  );
}

type Unknown = { account: { provider: "anthropic" | "openai"; id: string } | null; litellmUserId: string | null; keyHash: string | null };

export async function attributeAction(who: Unknown, _prev: FormState, form: FormData): Promise<FormState> {
  return run((v) => attribute(v, { ...who, userId: text(form, "userId"), teamId: text(form, "teamId") }));
}
