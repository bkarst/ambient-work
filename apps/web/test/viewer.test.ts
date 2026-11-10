import { describe, expect, it } from "vitest";
import { isLoopbackHost } from "@/lib/viewer";

// The development sign-in notice is quiet only when the page was reached by this machine's own address.
describe("isLoopbackHost", () => {
  it("accepts this machine's names, with or without a port", () => {
    for (const host of ["localhost", "localhost:4100", "LOCALHOST:3000", "127.0.0.1", "127.0.0.1:4100", "127.1.2.3:80", "[::1]", "[::1]:4100"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  it("refuses any other address, and names that only start like one", () => {
    for (const host of [null, "", "192.168.1.5:4100", "10.0.0.2", "acme-webhooks.ngrok-free.dev", "localhost.example.com", "127.0.0.1.example.com", "[::]:4100", "0.0.0.0:4100"]) {
      expect(isLoopbackHost(host), String(host)).toBe(false);
    }
  });
});
