import { z } from "zod";

const ids = (pattern: RegExp) => z.array(z.string().regex(pattern)).max(100).default([]);
const secret = z.string().min(1).max(512).refine(value => !/[\s\0]/.test(value));
const accessMode = z.enum(["chat", "assistant"]).optional();
export const ChannelsSchema = z.object({
  telegram: z.object({
    token: secret.regex(/^\d+:[A-Za-z0-9_-]+$/), allowedChatIds: ids(/^-?\d{1,20}$/), accessMode,
  }).strict().optional(),
  discord: z.object({
    token: secret, allowedChannelIds: ids(/^\d{1,20}$/), allowedUserIds: ids(/^\d{1,20}$/), accessMode,
  }).strict().optional(),
  imessage: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("bluebubbles"), baseUrl: z.url().max(2048).refine(value => {
        const url = new URL(value);
        return !url.username && !url.password && !url.search && !url.hash && (url.protocol === "https:" ||
          (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
      }), password: z.string().min(1).max(512), allowedChatIds: ids(/^[^\x00-\x1f\x7f]{1,300}$/), accessMode,
    }).strict(),
    z.object({ mode: z.literal("macos"), allowedChatIds: ids(/^(?:\+?[0-9]{1,20}|[A-Za-z0-9._%+\-]+@[A-Za-z0-9.-]+)$/), accessMode }).strict(),
  ]).optional(),
}).strict().default({});

export type ChannelsConfig = z.infer<typeof ChannelsSchema>;
