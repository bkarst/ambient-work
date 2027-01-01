import { resolve } from "node:path";
import { expect, test } from "vitest";
import { loadConfig } from "../src/config";

test("a relative payload directory starts at the repository root, an absolute one is kept", () => {
  const dir = (value?: string) => loadConfig({ AMBIENT_PAYLOAD_DIR: value } as unknown as NodeJS.ProcessEnv).payloads.dir;
  expect(dir("var/payloads")).toBe(resolve(import.meta.dirname, "../../../var/payloads"));
  expect(dir("/data/payloads")).toBe("/data/payloads");
  expect(dir(" ")).toBeUndefined();
  expect(dir()).toBeUndefined();
});
