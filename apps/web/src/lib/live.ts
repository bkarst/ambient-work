// Live board updates: one Postgres LISTEN per server process, fanned out to every open SSE stream.
import "server-only";
import { TASK_CHANNEL, type TaskNotification } from "@ambiently/db";
import { pg } from "./db";

type Listener = (n: TaskNotification) => void;

const state = globalThis as unknown as { ambientLive?: { listeners: Set<Listener>; started: Promise<unknown> | null } };
const live = (state.ambientLive ??= { listeners: new Set(), started: null });

export function subscribe(listener: Listener): () => void {
  live.listeners.add(listener);
  live.started ??= pg
    .listen(TASK_CHANNEL, (payload) => {
      let n: TaskNotification;
      try {
        n = JSON.parse(payload);
      } catch {
        return;
      }
      for (const l of live.listeners) l(n);
    })
    .catch((err) => {
      console.error("[live] listen failed", err);
      live.started = null;
    });
  return () => void live.listeners.delete(listener);
}
