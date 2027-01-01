"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ZodError } from "zod";
import type { FormState } from "@/components/settings-form";
import { createFirstOrg, orgExists } from "@/lib/first-run";
import { sampleOffered, startWithSample } from "@/lib/sample";
import { addRepo, SettingsError } from "@/lib/settings-mutations";
import { AccessError, DEV_USER_COOKIE, devAuthEnabled, getViewer } from "@/lib/viewer";

const text = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

function failure(err: unknown): FormState {
  if (err instanceof AccessError || err instanceof SettingsError) return { ok: false, message: err.message };
  if (err instanceof ZodError) return { ok: false, message: err.issues[0]?.message ?? "Check the form" };
  throw err;
}

export async function createOrgAction(_prev: FormState, form: FormData): Promise<FormState> {
  try {
    const { userId } = await createFirstOrg({ orgName: text(form, "orgName"), name: text(form, "name"), email: text(form, "email"), teamName: text(form, "teamName"), keyPrefix: text(form, "keyPrefix") });
    // Until sign-in is built, the dashboard knows who is looking from this development cookie.
    if (devAuthEnabled()) (await cookies()).set(DEV_USER_COOKIE, userId, { httpOnly: true, sameSite: "lax", path: "/" });
  } catch (err) {
    return failure(err);
  }
  revalidatePath("/", "layout");
  redirect("/welcome");
}

/** Shows the sample data instead of setting anything up. */
export async function loadSampleAction(): Promise<FormState> {
  try {
    if (!sampleOffered()) throw new SettingsError("The sample data needs the development sign-in, which is off here");
    if (await orgExists()) throw new SettingsError("This dashboard has already been set up");
    const { viewerId } = await startWithSample();
    (await cookies()).set(DEV_USER_COOKIE, viewerId, { httpOnly: true, sameSite: "lax", path: "/" });
  } catch (err) {
    return failure(err);
  }
  revalidatePath("/", "layout");
  redirect("/");
}

/** Maps each repository the form assigns a team to. Fields are named `repo:<owner/name>`. */
export async function mapReposAction(_prev: FormState, form: FormData): Promise<FormState> {
  let mapped = 0;
  try {
    const viewer = await getViewer();
    for (const [name, teamId] of form.entries()) {
      if (!name.startsWith("repo:") || !teamId) continue;
      await addRepo(viewer, String(teamId), name.slice("repo:".length));
      mapped++;
    }
  } catch (err) {
    return failure(err);
  }
  revalidatePath("/", "layout");
  return { ok: true, message: mapped ? `Mapped ${mapped} ${mapped === 1 ? "repository" : "repositories"}` : "Nothing was chosen" };
}
