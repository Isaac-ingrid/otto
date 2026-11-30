import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { PreviewMachine } from "../src/index.ts";

describe("PreviewMachine control API", () => {
  it("answers unauthorized status probes without waking a paired machine", async () => {
    const response = await SELF.fetch("https://example.com/status");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("reports the unpaired status through the control API", async () => {
    const response = await SELF.fetch("https://example.com/status", {
      headers: { authorization: "Bearer test-machine-key-not-a-secret" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ phase: "unpaired", deviceId: "" });
  });

  it("emits monotonically increasing event seq numbers for start_worker", async () => {
    const stub = env.PreviewMachine.get(env.PreviewMachine.idFromName("seq-test"));
    const sent = await runInDurableObject(stub, async (instance: PreviewMachine) => {
      const frames: Array<Record<string, unknown>> = [];
      const mockSocket = {
        readyState: WebSocket.OPEN,
        send(payload: string) {
          frames.push(JSON.parse(payload) as Record<string, unknown>);
        },
      } as unknown as WebSocket;

      const internal = instance as unknown as {
        socket: WebSocket | null;
        handleCommand(socket: WebSocket, cmdId: string, kind: string, args: Record<string, unknown>): Promise<void>;
      };
      internal.socket = mockSocket;
      await internal.handleCommand(mockSocket, "cmd-seq-1", "start_worker", {
        workerId: "w_preview_seq",
        prompt: "smoke test",
      });
      return frames;
    });

    const eventBatches = sent
      .filter((frame) => frame.t === "events")
      .flatMap((frame) => (frame.batch as Array<{ type: string; seq: number; workerId: string }>));
    expect(eventBatches.map((e) => [e.type, e.seq])).toEqual([
      ["started", 1],
      ["progress", 2],
      ["report", 3],
      ["settled", 4],
    ]);
  });
});
