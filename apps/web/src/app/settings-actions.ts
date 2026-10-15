"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ZodError } from "zod";
import type { FormState } from "@/components/settings-form";
import { chooseSite, clearPushLock, disconnectTool, includeExistingRepos, OAUTH_COOKIE, setContainerCreation, rotateWebhookSecret, setContainers, setPushTarget, startOAuth, switchToPull, switchToPush, tieRepo, untieRepo, writePending, type OAuthPending } from "@/lib/integration-mutations";
import { unlinkTaskWorkItem } from "@/lib/mutations";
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

// -- integrations (spec/pms-integration.md § Dashboard) --------------------------------------------

/**
 * Connects a tool. For Jira and GitHub the webhook's URL and secret come back once, to copy into the
 * tool's webhook; the connection then appears on the page with a link to pick its projects or boards.
 * monday.com's webhooks are made by Ambiently, so it goes straight to picking.
 */
/**
 * Connect (or, with a connection id, reconnect) Jira or monday.com: sends the admin's browser to the
 * tool's consent screen for Ambiently's app, remembering the request in an HttpOnly cookie that the
 * callback (app/api/v1/integrations/oauth/[tool]/callback) checks.
 */
export async function connectWithOAuthAction(_prev: FormState, form: FormData): Promise<FormState> {
  let started: { url: string; pending: OAuthPending } | null = null;
  const state = await run(async (v) => {
    started = await startOAuth(v, { tool: text(form, "tool") as "jira" | "monday", site: text(form, "site") || undefined, connectionId: text(form, "connectionId") || undefined });
  });
  const out = started as { url: string; pending: OAuthPending } | null;
  if (!state.ok || !out) return state;
  (await cookies()).set(OAUTH_COOKIE, writePending(out.pending), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 600 });
  redirect(out.url);
}

/** The Jira site to connect, when the authorization reaches several; then on to its projects. */
export async function chooseSiteAction(connectionId: string, siteId: string): Promise<FormState> {
  const state = await run(async (v) => chooseSite(v, connectionId, siteId));
  if (state.ok) redirect(`/settings/integrations?pick=${connectionId}`);
  return state;
}

export async function setContainersAction(connectionId: string, _prev: FormState, form: FormData): Promise<FormState> {
  const picked = form.getAll("container").map(String);
  const state = await run(async (v) => {
    const out = await setContainers(v, {
      connectionId,
      containers: picked.map((externalId) => ({
        externalId,
        statusField: text(form, `status:${externalId}`) || undefined,
        assigneeField: text(form, `people:${externalId}`) || undefined,
        linkField: text(form, `link:${externalId}`) || undefined,
      })),
    });
    return `Connected ${out.added} ${out.added === 1 ? "project or board" : "projects and boards"}${out.proposedTies ? `; ${out.proposedTies} ${out.proposedTies === 1 ? "tie" : "ties"} proposed to team admins` : ""}`;
  });
  if (state.ok) redirect("/settings/integrations");
  return state;
}

export async function rotateSecretAction(connectionId: string): Promise<FormState> {
  const state = await run(async (v) => rotateWebhookSecret(v, connectionId));
  if (!state.ok) return state;
  return { ok: true, message: "Put the new secret in the webhook within 24 hours; the old one works until then.", secret: state.message };
}

export async function disconnectToolAction(connectionId: string, removeWritten: boolean): Promise<FormState> {
  const state = await run(async (v) => {
    const r = await disconnectTool(v, connectionId, removeWritten);
    return r.linksFailed ? `Disconnected; ${r.linksFailed} ${r.linksFailed === 1 ? "link" : "links"} in the tool could not be removed` : "Disconnected";
  });
  if (state.ok) redirect("/settings/integrations");
  return state;
}

export async function tieRepoAction(teamId: string, repo: string, _prev: FormState, form: FormData): Promise<FormState> {
  return run(async (v) => {
    await tieRepo(v, teamId, repo, text(form, "containerId"));
    return "Tied";
  });
}

export async function acceptTieAction(teamId: string, repo: string, containerId: string): Promise<FormState> {
  return run(async (v) => {
    await tieRepo(v, teamId, repo, containerId);
    return "Tied";
  });
}

export async function untieRepoAction(teamId: string, repo: string, containerId: string): Promise<FormState> {
  return run(async (v) => {
    await untieRepo(v, teamId, repo, containerId);
    return "Removed";
  });
}

/** From a team's review list: "Not this work item", in one click. */
export async function reviewUnlinkAction(taskKey: string, workItemId: string): Promise<FormState> {
  return run(async (v) => {
    await unlinkTaskWorkItem(v, taskKey, { workItemId, reason: "wrong_item" });
    return "Removed";
  });
}

/** Switch a project or board to push mode, with what the form says creating there needs. */
export async function switchToPushAction(containerId: string, _prev: FormState, form: FormData): Promise<FormState> {
  const prefixed = (prefix: string) => Object.fromEntries([...form.keys()].filter((k) => k.startsWith(prefix)).map((k) => [k.slice(prefix.length), text(form, k)]));
  const state = await run(async (v) => {
    const out = await switchToPush(v, {
      containerId,
      issueType: text(form, "issueType") || undefined,
      requiredFields: prefixed("required:"),
      groupId: text(form, "groupId") || undefined,
      descriptionField: text(form, "descriptionField") || undefined,
      statusMap: form.has("statusMapShown") ? prefixed("status:") : undefined,
      acknowledged: (form.get("acknowledged") === "on") as true,
    });
    return `Push mode is on${out.targets ? ` for ${out.targets} ${out.targets === 1 ? "repository" : "repositories"}` : ""}`;
  });
  if (state.ok) redirect("/settings/integrations");
  return state;
}

export async function switchToPullAction(containerId: string): Promise<FormState> {
  return run(async (v) => {
    await switchToPull(v, containerId);
    return "Back to pull mode";
  });
}

export async function setPushTargetAction(teamId: string, repo: string, containerId: string): Promise<FormState> {
  return run(async (v) => {
    await setPushTarget(v, teamId, repo, containerId);
    return "Push target set";
  });
}

export async function clearPushLockAction(workItemId: string, field: string): Promise<FormState> {
  return run(async (v) => {
    await clearPushLock(v, workItemId, field);
    return "Ambiently writes it again at the next refresh";
  });
}

/** Turn on a project (Jira) or board (monday.com) for each new repository, in push mode. */
export async function createContainersOnAction(connectionId: string, _prev: FormState, form: FormData): Promise<FormState> {
  return run(async (v) => {
    await setContainerCreation(v, { connectionId, on: true, acknowledged: form.get("acknowledged") === "on" });
    return "On: each new repository gets its own, in push mode";
  });
}

export async function createContainersOffAction(connectionId: string): Promise<FormState> {
  return run(async (v) => {
    await setContainerCreation(v, { connectionId, on: false });
    return "Off";
  });
}

export async function includeExistingReposAction(connectionId: string): Promise<FormState> {
  return run(async (v) => {
    await includeExistingRepos(v, connectionId);
    return "The repositories that have none get theirs over the next few minutes";
  });
}
