import { randomBytes, randomInt } from "node:crypto";

export const personas = ["meera", "tara"] as const;
export type Persona = (typeof personas)[number];

export const firstWords =
  "amber apple ash aspen autumn bamboo basil beach berry birch bloom breeze brook cactus candle canyon cedar cherry cinder citron cliff clover cocoa coral cotton cove crane creek crystal daisy dawn delta dew dune eagle echo ember fern fig finch flint forest fossil frost garden ginger glade granite grape grove harbor hazel heron hill holly honey iris island ivory ivy jade jasmine juniper".split(
    " ",
  );
export const secondWords =
  "kite lagoon lake larch lark laurel lemon lily lime linen lotus lynx mango maple marble meadow mint mist moon moss nectar nest nutmeg oak oasis ocean olive onyx orchid otter owl palm peach pearl pebble pepper pine plum pond poppy prairie quartz quill rain reed reef ridge river robin rose sage sand shell sky slate snow spruce star stone summit sunset thyme tide".split(
    " ",
  );
export const numberRange = [100_000_000, 1_000_000_000] as const;

export interface GuestConfig {
  // Live practice copies (one copy is both people).
  limit: number;
}

export function loadGuestConfig(
  env: NodeJS.ProcessEnv,
): GuestConfig | undefined {
  if (env.SVAGRANT_GUESTS !== "on") return undefined;
  const limit = Number(env.SVAGRANT_GUEST_LIMIT?.trim() || "200");
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error("Invalid setting SVAGRANT_GUEST_LIMIT");
  return { limit };
}

const pick = (words: string[]) => words[randomInt(words.length)]!;

export function newGuest(persona: Persona) {
  return {
    persona,
    profileId: `${persona}-${randomBytes(12).toString("hex")}`,
    password: `${pick(firstWords)}-${pick(secondWords)}-${randomInt(...numberRange)}`,
  };
}
