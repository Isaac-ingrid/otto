// Bidirectional application-level heartbeat (ADR-0001 correction to protocol §3.2):
// the connector sends uplink `ping`, the DO replies downlink `pong`.
import { z } from "zod";

export const PingMessageSchema = z.object({
  t: z.literal("ping"),
  id: z.string(),
  takeovers: z.array(z.object({takeoverId:z.string().max(160),head:z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)})).max(128).optional(),
});

export type PingMessage = z.infer<typeof PingMessageSchema>;

export const PongMessageSchema = z.object({
  t: z.literal("pong"),
  re: z.string(),
  observeTakeovers: z.array(z.string()).optional(),
});

export type PongMessage = z.infer<typeof PongMessageSchema>;
