"use server";

import type { TaskStatus } from "@ambiently/db";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ZodError } from "zod";
import type { FormState } from "@/components/settings-form";
import { acceptTaskWorkItem, dismissTaskWorkItem, editTask, linkTaskWorkItemByReference, moveTask, planTask, resolveSuggestion, resumeAuto, setCriterion, unlinkTaskWorkItem, type RemovalReason } from "@/lib/mutations";
import { AccessError, DEV_USER_COOKIE, devAuthEnabled, getViewer } from "@/lib/viewer";

// Every action re-reads the viewer and the mutation re-checks their rights: Server Functions are
// reachable by direct POST, not only through this UI.

function refresh() {
  revalidatePath("/", "layout");
}

export async function moveTaskAction(key: string, status: TaskStatus) {
  await moveTask(await getViewer(), key, status);
  refresh();
}

export async function resumeAutoAction(key: string) {
  await resumeAuto(await getViewer(), key);
  refresh();
}

export async function editTaskAction(key: string, formData: FormData) {
  const patch: Record<string, string> = {};
  for (const f of ["title", "description"]) {
    const value = formData.get(f);
    if (typeof value === "string") patch[f] = value;
  }
  await editTask(await getViewer(), key, patch);
  refresh();
}

export async function setCriterionAction(key: string, index: number, done: boolean) {
  await setCriterion(await getViewer(), key, index, done);
  refresh();
}

export async function resolveSuggestionAction(key: string, accept: boolean) {
  await resolveSuggestion(await getViewer(), key, accept);
  refresh();
}

export async function planTaskAction(formData: FormData) {
  const text = (name: string) => String(formData.get(name) ?? "").trim();
  const key = await planTask(await getViewer(), {
    teamId: text("teamId"),
    title: text("title"),
    description: text("description"),
    ownerId: text("ownerId") || null,
    priority: (text("priority") || null) as "P0" | "P1" | "P2" | "P3" | null,
    dueDate: text("dueDate") || null,
    repo: text("repo") || null,
    acceptanceCriteria: text("criteria")
      .split("\n")
      .map((line) => line.replace(/^[-*\s]+/, "").trim())
      .filter(Boolean)
      .map((line) => ({ text: line, done: false })),
  });
  refresh();
  redirect(`${text("returnTo") || "/planning"}${text("returnTo").includes("?") ? "&" : "?"}task=${key}`);
}

/** Development only: act as another seeded user. */
export async function switchDevUserAction(formData: FormData) {
  if (!devAuthEnabled()) return;
  (await cookies()).set(DEV_USER_COOKIE, String(formData.get("userId")), { httpOnly: true, sameSite: "lax", path: "/" });
  refresh();
  redirect("/");
}

// -- work items (spec/pms-integration.md § Correcting associations) ---------------------------------

/** "Not this work item", with an optional reason and, when the link came from a branch, a block on that branch. */
export async function unlinkWorkItemAction(key: string, formData: FormData): Promise<FormState> {
  try {
    await unlinkTaskWorkItem(await getViewer(), key, {
      workItemId: String(formData.get("workItemId") ?? ""),
      reason: (String(formData.get("reason") ?? "") || undefined) as RemovalReason | undefined,
      blockBranch: formData.get("blockBranch") === "on",
    });
    refresh();
    return { ok: true, message: "Removed" };
  } catch (err) {
    return failed(err);
  }
}

export async function acceptWorkItemAction(key: string, workItemId: string) {
  await acceptTaskWorkItem(await getViewer(), key, workItemId);
  refresh();
}

export async function dismissWorkItemAction(key: string, workItemId: string) {
  await dismissTaskWorkItem(await getViewer(), key, workItemId);
  refresh();
}

/** Links a work item by its reference, as written in the tool. */
export async function linkWorkItemAction(key: string, _prev: FormState, formData: FormData): Promise<FormState> {
  try {
    const reference = await linkTaskWorkItemByReference(await getViewer(), key, String(formData.get("reference") ?? ""));
    refresh();
    return { ok: true, message: `Linked ${reference}` };
  } catch (err) {
    return failed(err);
  }
}

function failed(err: unknown): FormState {
  if (err instanceof AccessError) return { ok: false, message: err.message };
  if (err instanceof ZodError) return { ok: false, message: err.issues[0]?.message ?? "Check the form" };
  throw err;
}
