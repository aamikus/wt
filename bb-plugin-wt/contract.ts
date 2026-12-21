import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// what the server asks of the machine that holds the checkout
export const hostContract = defineRpcContract({
  create: {
    input: z.object({ command: z.string(), repo: z.string(), name: z.string() }).strict(),
    output: z.object({ path: z.string().nullable(), base: z.string().nullable(), log: z.string() }).strict(),
  },
  remove: {
    input: z.object({ command: z.string(), path: z.string() }).strict(),
    output: z.object({ removed: z.boolean(), log: z.string() }).strict(),
  },
});
