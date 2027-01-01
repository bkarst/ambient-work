// Takes the sample data out again. Only ever the sample: every statement names its org.
import {
  apiKey, auditLog, billingContainer, billingLine, call, githubAccount, hookEvent, hookToken, linkBlock, membership, org, pmsConnection, pmsContainer, pmsEvent, projectContainer,
  providerAccount, pullRequest, session, signal, summary, task, taskCommit, taskContributor, taskEvent, taskLink, taskPullRequest, taskWorkItem, team, teamRepo, turn, user, workItem,
  type Tx,
} from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { eq } from "drizzle-orm";

/** Each table before the ones its rows point at. A test checks that no table with an `org_id` is missing. */
const TABLES = [
  auditLog, summary, taskEvent, taskContributor, taskLink, taskWorkItem, taskPullRequest, taskCommit, linkBlock, workItem, pullRequest, pmsEvent, projectContainer, pmsContainer, pmsConnection,
  githubAccount, signal, call, turn, hookEvent, session, task, billingLine, billingContainer, hookToken, apiKey, providerAccount, membership, teamRepo, user, team,
];

/** Deletes the sample org and everything recorded in it, including what was tried out on it. */
export async function removeSample(tx: Tx): Promise<boolean> {
  for (const t of TABLES) await tx.delete(t).where(eq(t.orgId, SAMPLE_ORG_ID));
  return (await tx.delete(org).where(eq(org.id, SAMPLE_ORG_ID)).returning({ id: org.id })).length > 0;
}
