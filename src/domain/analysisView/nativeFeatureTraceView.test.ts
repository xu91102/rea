import { expect, it } from "vitest";
import { ANALYSIS_EVIDENCE_PREDICATE } from "../evidence.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

it("continues byte-bounded native trace pages without dropping an oversized retained row", () => {
  const unknowns = [
    ...Array.from({ length: 3 }, (_, i) => `row-${i}-${"终".repeat(120_000)}`),
    "终".repeat(400_000),
    "last unknown",
  ];
  const parent: AnalysisViewParent = {
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "trace_feature",
    predicateType: ANALYSIS_EVIDENCE_PREDICATE,
    parameters: { query: "goal" },
    artifact: null,
    limitations: ["Provider coverage was partial."],
    normalizedResult: {
      query: "goal",
      search_mode: "literal",
      matches: [],
      references: [],
      truncated: true,
      residual_unknowns: unknowns,
    },
  };
  const page = (
    offset: number,
    indices: number[],
    nextOffset: number | null,
  ) => {
    const result = projectAnalysisView(parent, {
      kind: "native-feature-trace",
      collection: "unknowns",
      offset,
      limit: 5,
    });
    if (!result.ok) throw result.error;
    const value = result.value;
    if (value.kind !== "native-feature-trace")
      throw new Error("Expected trace page");
    expect(value.items.rows.map(({ source_index }) => source_index)).toEqual(
      indices,
    );
    expect(value.items.rows).toStrictEqual(
      indices.map((source_index) => ({
        source_index,
        value: unknowns[source_index],
      })),
    );
    expect(value.parent_evidence_id).toBe(parent.evidenceId);
    expect(value.summary.truncated).toBe(true);
    expect(value.coverage).toMatchObject({
      total: unknowns.length,
      next_offset: nextOffset,
      exhausted: nextOffset === null,
    });
    return Buffer.byteLength(JSON.stringify(value));
  };

  expect(page(0, [0, 1], 2)).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(page(2, [2], 3)).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(page(3, [3], 4)).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
  expect(page(4, [4], null)).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
});

it("retains the parent when even an empty native trace page cannot fit", () => {
  const parent: AnalysisViewParent = {
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "trace_feature",
    predicateType: ANALYSIS_EVIDENCE_PREDICATE,
    parameters: { query: "goal" },
    artifact: null,
    limitations: [],
    normalizedResult: {
      query: "goal",
      search_mode: "literal",
      matches: [],
      references: [],
      truncated: false,
      residual_unknowns: [],
    },
  };
  const result = projectAnalysisView(parent, {
    kind: "native-feature-trace",
    collection: "matches",
    address: "a".repeat(ANALYSIS_VIEW_PAGE_BYTES),
    offset: 0,
    limit: 5,
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      resource: "transport",
      reportedLimits: {
        parent_evidence_id: parent.evidenceId,
        collection: "matches",
        limit_bytes: ANALYSIS_VIEW_PAGE_BYTES,
      },
    },
  });
});
