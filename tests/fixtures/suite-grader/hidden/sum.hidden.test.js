// Versteckter Test (nur in der Suite, nicht im Arbeitsordner des Agenten)
import { test } from "node:test";
import assert from "node:assert/strict";
import { sum } from "./sum.js";

test("sum: versteckte Fälle", () => {
  assert.equal(sum(2, 3), 5);
  assert.equal(sum(-1, 1), 0);
  assert.equal(sum(0.5, 0.25), 0.75);
});
