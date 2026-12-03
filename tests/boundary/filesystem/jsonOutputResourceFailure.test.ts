import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const failure = vi.hoisted(() => ({ code: "", linkCode: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...filesystem,
    mkdtemp: async (...args: Parameters<typeof filesystem.mkdtemp>) => {
      if (failure.code !== "")
        throw Object.assign(new Error("controlled staging refusal"), {
          code: failure.code,
        });
      return filesystem.mkdtemp(...args);
    },
    link: async (...args: Parameters<typeof filesystem.link>) => {
      if (failure.linkCode !== "")
        throw Object.assign(new Error("controlled hard-link refusal"), {
          code: failure.linkCode,
        });
      return filesystem.link(...args);
    },
  };
});
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { writeTextParts } from "../../../src/resources/TextFileWrite.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { redactExplicitFailure } from "../../../src/domain/explicitSensitiveFailure.js";

it.each([
  ["EFBIG", "file-size allowance"],
  ["ENOSPC", "space or quota"],
  ["EDQUOT", "space or quota"],
] as const)(
  "preserves the %s host resource refusal through redaction",
  async (code, guidance) => {
    const root = await createTestTempDirectory("rea-write-resource-");
    const resources = new ArtifactResourceScope();
    onTestFinished(() => resources.close());
    failure.code = code;
    try {
      const result = await writeTextParts(
        ["bytes"],
        join(root, "out.json"),
        false,
        resources,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const projected = projectAnalysisError(
          redactExplicitFailure(result.error, ["unrelated-secret"]),
        );
        expect(projected).toMatchObject({
          code: "resource_constraint",
          category: "resource_constraint",
          retryable: false,
          details: {
            operation: "write",
            reason: "storage-limit",
            system_code: code,
            path: join(root, "out.json"),
          },
        });
        expect(projected.remediation.action).toContain(guidance);
        const excluded = projectAnalysisError(
          redactExplicitFailure(result.error, [code]),
        );
        expect(excluded.details).not.toHaveProperty("system_code");
        expect(excluded.remediation.action).toContain("file-size allowance");
      }
      expect(await readdir(root)).toEqual([]);
    } finally {
      failure.code = "";
    }
  },
);

/** Fail after the first staged part has been written, before publication. */
function* limitedParts(): Generator<string> {
  yield "staged bytes";
  throw Object.assign(new Error("file size limit"), { code: "EFBIG" });
}

it.each([false, true])(
  "retains a staged EFBIG and cleans or retries its owner (cleanup fails: %s)",
  async (cleanupFails) => {
    const root = await createTestTempDirectory("rea-staged-resource-");
    const output = join(root, "out.json");
    const resources = new ArtifactResourceScope();
    const { OwnedStagedOutput } =
      await import("../../../src/filesystem/OwnedStagedOutput.js");
    const close = vi.spyOn(OwnedStagedOutput.prototype, "close");
    if (cleanupFails)
      close.mockRejectedValueOnce(new Error("controlled cleanup refusal"));
    try {
      const result = await writeTextParts(
        limitedParts(),
        output,
        false,
        resources,
      );
      if (result.ok) throw new Error("Expected resource refusal");
      const redacted = redactExplicitFailure(result.error, [
        "unrelated-secret",
      ]);
      const projected = projectAnalysisError(redacted);
      expect(projected).toMatchObject({
        code: cleanupFails ? "cleanup_incomplete" : "resource_constraint",
        details: {
          reason: "storage-limit",
          system_code: "EFBIG",
          path: output,
        },
      });
      const staging = (await readdir(root)).filter((name) =>
        name.startsWith(".rea-write-"),
      );
      expect(staging).toHaveLength(cleanupFails ? 1 : 0);
      expect((await readdir(root)).includes("out.json")).toBe(false);
      if (cleanupFails) {
        expect(resources.hasPending).toBe(true);
        expect(redacted.cleanupResources).toContain(join(root, staging[0]!));
        await resources.retryCleanup();
        expect(resources.hasPending).toBe(false);
        expect(redacted.cleanupIncomplete).toBe(false);
        expect(projectAnalysisError(redacted)).toMatchObject({
          code: "resource_constraint",
          details: {
            reason: "storage-limit",
            system_code: "EFBIG",
            path: output,
          },
        });
        expect(await readdir(root)).toEqual([]);
      }
    } finally {
      close.mockRestore();
      await resources.close();
    }
  },
);

it.each([
  ["EPERM", false],
  ["ENOTSUP", false],
  ["EOPNOTSUPP", false],
  ["ENOSYS", false],
  ["EXDEV", false],
  ["ENOTSUP", true],
] as const)(
  "reports %s from no-overwrite publication (cleanup fails: %s)",
  async (code, cleanupFails) => {
    const root = await createTestTempDirectory("rea-write-link-");
    const output = join(root, "out.json");
    const resources = new ArtifactResourceScope();
    const { OwnedStagedOutput } =
      await import("../../../src/filesystem/OwnedStagedOutput.js");
    const close = vi.spyOn(OwnedStagedOutput.prototype, "close");
    if (cleanupFails)
      close.mockRejectedValueOnce(new Error("controlled cleanup refusal"));
    failure.linkCode = code;
    try {
      const result = await writeTextParts(["bytes"], output, false, resources);
      if (result.ok) throw new Error("Expected the hard link to be refused");
      const redacted = redactExplicitFailure(result.error, [
        "unrelated-secret",
      ]);
      const projected = projectAnalysisError(redacted);
      const expected = {
        operation: "write",
        reason: "hard-link-refused",
        system_code: code,
        path: output,
      };
      expect(projected).toMatchObject({
        code: cleanupFails ? "cleanup_incomplete" : "capability_unavailable",
        details: expected,
      });
      const entries = await readdir(root);
      expect(entries).not.toContain("out.json");
      expect(entries).toHaveLength(cleanupFails ? 1 : 0);
      if (cleanupFails) {
        expect(resources.hasPending).toBe(true);
        await resources.retryCleanup();
        expect(resources.hasPending).toBe(false);
      }
      expect(await readdir(root)).toEqual([]);
      expect(projectAnalysisError(redacted)).toMatchObject({
        code: "capability_unavailable",
        category: "unavailable",
        retry_class: "change_first",
        details: expected,
      });
      expect(projectAnalysisError(redacted).remediation.action).toContain(
        "filesystem that permits hard links",
      );
    } finally {
      failure.linkCode = "";
      close.mockRestore();
      await resources.close();
    }
  },
);

it("keeps EPERM from staging separate from a hard-link refusal", async () => {
  const root = await createTestTempDirectory("rea-write-stage-");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  failure.code = "EPERM";
  try {
    const result = await writeTextParts(
      ["bytes"],
      join(root, "out.json"),
      false,
      resources,
    );
    if (result.ok) throw new Error("Expected staging to be refused");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "execution_failure",
      details: { operation: "write", reason: "io" },
    });
    expect(projected.details).not.toHaveProperty("system_code");
    expect(await readdir(root)).toEqual([]);
  } finally {
    failure.code = "";
  }
});
