// The sample data (services/worker/src/sample): a made-up org to look around in before there is a real one.
import "server-only";
import { org } from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { devAuthEnabled } from "./viewer";

/** Whether the org this dashboard shows is the sample. */
export async function showingSample(): Promise<boolean> {
  return (await db.$count(org, eq(org.id, SAMPLE_ORG_ID))) > 0;
}

/** Whether the first-run page can offer it: without the development sign-in there is nobody to look at it as. */
export const sampleOffered = () => devAuthEnabled();

/** Fills an empty deployment with the sample, and returns who to look at it as. */
export async function startWithSample(): Promise<{ viewerId: string }> {
  // Loaded here alone: it brings the whole engine with it, which no page needs.
  const { loadSample } = await import("@ambiently/worker/sample");
  return loadSample(db);
}
