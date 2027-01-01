import { describe, expect, it, vi } from "vitest";
import { fetchSnapshot } from "../src/lib/snapshot.js";
import { fakeOctokit } from "./_helpers/octokit.js";

describe("fetchSnapshot", () => {
  it("reads only the relevant directory listings and no file bodies", async () => {
    const oct = fakeOctokit({
      default_branch: "trunk",
      files: [".github/CODEOWNERS", ".github/ISSUE_TEMPLATE/config.yml",
        ".devcontainer/devcontainer.json", "src/nested/SECURITY.md", "Dockerfile"],
    });
    const trees = vi.spyOn(oct.rest.git, "getTree");
    const content = vi.spyOn(oct.rest.repos, "getContent");
    const snap = await fetchSnapshot(oct, "octocat", "repo");
    expect(snap).toMatchObject({ hasCodeowners: true, hasIssueTemplate: true,
      hasDevcontainer: true, hasSecurityPolicy: false, hasDockerfile: true });
    expect(trees).toHaveBeenCalledTimes(4);
    expect(trees.mock.calls[0]?.[0]?.tree_sha).toBe("trunk");
    expect(content).not.toHaveBeenCalled();
  });

  it("checks individual paths only under a truncated listing", async () => {
    const oct = fakeOctokit({ files: [".devcontainer/devcontainer.json", "SECURITY.md"] });
    const tree = oct.rest.git.getTree;
    vi.spyOn(oct.rest.git, "getTree").mockImplementation(async params => {
      const res = await tree(params);
      if (params?.tree_sha === "dir:.devcontainer/") {
        res.data.truncated = true;
        res.data.tree = [];
      }
      return res;
    });
    const content = vi.spyOn(oct.rest.repos, "getContent");
    const snap = await fetchSnapshot(oct, "octocat", "repo");
    expect(snap).toMatchObject({ hasDevcontainer: true, hasSecurityPolicy: true });
    expect(content).toHaveBeenCalledTimes(1);
  });

  it("populates a clean snapshot from a well-equipped repo", async () => {
    const oct = fakeOctokit({
      readme: "# A great repo\n".repeat(200),
      files: [".env.example", "CONTRIBUTING.md", "SECURITY.md", "Dockerfile"],
      topics: ["cli"],
      workflows: 2,
      license: { spdx_id: "MIT", name: "MIT License" },
    });
    const snap = await fetchSnapshot(oct, "octocat", "good");
    expect(snap.hasReadme).toBe(true);
    expect(snap.readmeLength).toBeGreaterThan(0);
    expect(snap.hasEnvExample).toBe(true);
    expect(snap.hasContributing).toBe(true);
    expect(snap.hasSecurityPolicy).toBe(true);
    expect(snap.hasDockerfile).toBe(true);
    expect(snap.workflowsCount).toBe(2);
    expect(snap.license?.spdxId).toBe("MIT");
    expect(snap.defaultBranch).toBe("main");
  });

  it("handles a bare repo with no README and no key files", async () => {
    const oct = fakeOctokit({ readme: undefined, files: [] });
    const snap = await fetchSnapshot(oct, "octocat", "bare");
    expect(snap.hasReadme).toBe(false);
    expect(snap.readmeLength).toBe(0);
    expect(snap.hasEnvExample).toBe(false);
    expect(snap.hasContributing).toBe(false);
    expect(snap.license).toBeNull();
  });

  it("computes daysSinceLastCommit", async () => {
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const oct = fakeOctokit({ pushed_at: tenDaysAgo });
    const snap = await fetchSnapshot(oct, "octocat", "x");
    expect(snap.daysSinceLastCommit).toBeGreaterThanOrEqual(9);
    expect(snap.daysSinceLastCommit).toBeLessThanOrEqual(11);
  });
});
