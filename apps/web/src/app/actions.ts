"use server";

import type { TaskStatus } from "@ambiently/db";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { editTask, moveTask, planTask, resolveSuggestion, resumeAuto, setCriterion } from "@/lib/mutations";
import { DEV_USER_COOKIE, devAuthEnabled, getViewer } from "@/lib/viewer";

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
