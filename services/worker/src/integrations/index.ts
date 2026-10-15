// What the dashboard and the worker's main loop take from the integrations
// (spec/pms-integration.md, spec/github-integration.md).
export { ToolError } from "./adapter";
export type { Adapter, Budget, ContainerRef, ItemTarget, LinkTotals, NormalizedEvent, ToolFailure, WorkItemRef } from "./adapter";
export { associateTask, learnTies, sweepAssociations, tiesFor, TIE_MIN_LINKS, TIE_WINDOW_DAYS } from "./associate";
export { acceptSuggestion, dismissSuggestion, linkWorkItem, LINK_DEBOUNCE_MS, propose, scheduleLinkWrite, unlinkWorkItem, workItemTotals } from "./associations";
export type { Proposal, RemovalReason } from "./associations";
export { BACKFILL_DAYS, callTool, containerRefs, credentialFailed, disconnect, liveConnections, pollConnections, resumeConnection, scheduleBackfill } from "./connections";
export type { DisconnectResult } from "./connections";
export type { ConnectionRow, ContainerRow, DroppedToolEvent, IntegrationDeps } from "./deps";
export { openSecret, sealSecret, webhookSecrets } from "./secrets";
export { checkDelivery, DeliveryRefused, githubEvents, jiraEvents, mondayEvents, signDelivery } from "./deliveries";
export type { CheckedDelivery, Delivery } from "./deliveries";
export { applyEvent, enqueueEvents, heardFrom, maskEvent, MAX_ATTEMPTS, processToolEvents, TITLE_LIMIT, upsertWorkItem } from "./events";
export type { ToolEventsResult } from "./events";
export { FakeAdapter, FakeRegistry, FakeTool, formatTokens, seedFakes } from "./fake";
export type { FakeCall, FakeItem } from "./fake";
export { sweepLinkWrites, writeLink, workItemUrl } from "./links";
export { adapterFor } from "./registry";
export { closingReferencesIn, commitMessageIn, githubIssuesIn, jiraKeysIn, mondayIdsIn, pullRequestTextIn } from "./references";
export type { Reference, ReferenceKind } from "./references";
