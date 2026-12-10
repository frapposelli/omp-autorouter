// Half of a deliberate import cycle (see test/lint-rules.ts).
import { a } from "./a.ts";

export const b = (): unknown => a;
