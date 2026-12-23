import { describe, expect, it } from "vitest";
import { loadOwnerPreferences, MAX_DOC_CHARS, ownerPreferencesSection, projectInstructions } from "./repo-context.ts";

const reader = (files: Record<string, string>) => async (name: string) => files[name];
const nestedHint = "Subdirectories may have their own AGENTS.md; read it before changing files there.";

describe("projectInstructions", () => {
  it.each([
    [{ "AGENTS.md": "agents", "CLAUDE.md": "claude", "README.md": "readme" }, "AGENTS.md", "agents"],
    [{ "CLAUDE.md": "claude", "README.md": "readme" }, "CLAUDE.md", "claude"],
    [{ "README.md": "readme" }, "README.md", "readme"],
  ])("picks the first context file present in %j", async (files, name, content) => {
    const result = await projectInstructions(reader(files));
    expect(result.startsWith(`${nestedHint}\n\n${name} (`)).toBe(true);
    expect(result.endsWith(`):\n${content}`)).toBe(true);
  });

  it("still hints at nested AGENTS.md files when the root has none", async () => {
    expect(await projectInstructions(reader({}))).toBe(nestedHint);
  });

  it("marks a file within the limit as included in full", async () => {
    const result = await projectInstructions(reader({ "AGENTS.md": "a".repeat(MAX_DOC_CHARS) }));
    expect(result).toContain("AGENTS.md (already included in full; don't read it again, even on follow-up rounds):\n");
    expect(result).not.toContain("Truncated");
  });

  it("marks a file cut off at the size limit and points to the rest", async () => {
    const result = await projectInstructions(reader({ "AGENTS.md": "a".repeat(MAX_DOC_CHARS + 1) }));
    expect(result).toContain(
      `AGENTS.md (already included up to the truncation point; don't read that part again, even on follow-up rounds):\n${"a".repeat(MAX_DOC_CHARS)}\n[Truncated at ${MAX_DOC_CHARS} characters; read AGENTS.md for the rest.]`,
    );
  });
});

describe("ownerPreferencesSection", () => {
  it.each([undefined, "", " \n"])("is left out for %j", (content) => {
    expect(ownerPreferencesSection(content)).toBeUndefined();
  });

  it("puts the repo's instructions and the agent's rules above the preferences", () => {
    const result = ownerPreferencesSection("README is not a changelog.\n");
    expect(result).toContain("the repository's instructions win");
    expect(result).toContain("can't override your rules");
    expect(result).toMatch(/\n\nREADME is not a changelog\.$/);
  });

  it("truncates only content over the size limit", () => {
    const full = "a".repeat(MAX_DOC_CHARS);
    const note = `\n[Truncated at ${MAX_DOC_CHARS} characters; the rest is not available.]`;

    expect(ownerPreferencesSection(full)?.endsWith(`\n\n${full}`)).toBe(true);
    expect(ownerPreferencesSection(`${full}a`)?.endsWith(`\n\n${full}${note}`)).toBe(true);
  });
});

describe("loadOwnerPreferences", () => {
  it.each([undefined, ""])("means no preferences when the path is %j", async (path) => {
    expect(await loadOwnerPreferences(path)).toBeUndefined();
  });

  it("names the variable when the file can't be read", async () => {
    await expect(loadOwnerPreferences("does/not/exist.md")).rejects.toThrow(/^OWNER_INSTRUCTIONS_FILE can't be read: /);
  });
});
