import { test } from "bun:test";
import * as assert from "node:assert/strict";
import { DEFAULT_CONFIG, RUBRIC_VERSION } from "../src/domain/config.ts";
import { buildQuestions } from "../src/domain/evaluator.ts";
import { hash64 } from "../src/domain/textutil.ts";

/**
 * A digest of the question the judge is asked for the default tiers, per rubric version. Every logged
 * decision and every cached answer carries the version, so that answers to different questions are
 * never compared or reused as if they were the same.
 */
const RUBRICS: Record<number, string> = {
  1: "35bea888fd817f75",
};

test("rubric: the question the judge is asked is the one recorded for RUBRIC_VERSION", () => {
  assert.equal(
    hash64(buildQuestions(DEFAULT_CONFIG.tiers)),
    RUBRICS[RUBRIC_VERSION],
    [
      "The classification question (buildQuestions in src/domain/evaluator.ts, or a default tier's criteria in",
      "src/domain/config.ts) changed. Answers to the old and the new question are not comparable: add 1 to",
      "RUBRIC_VERSION in src/domain/config.ts, and record the new digest for that version in RUBRICS here.",
      "If the wording must stay as it was, undo the change instead.",
    ].join(" "),
  );
});
