// Half of a deliberate import cycle (see test/lint-rules.ts).
import { b } from "./b.ts";

export const a = (): unknown => b;
