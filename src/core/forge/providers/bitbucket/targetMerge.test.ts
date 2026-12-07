import { describe, expect, it, vi } from "vitest";
import { wayToSend } from "../../mergeWays";
import { BitbucketForge } from "./bitbucketForge";

// Intent: a requested merge reads its actual target branch's strategies.
describe("a Bitbucket pull request's target", () => {
  it("selects the target's rebase instead of main's squash", async () => {
    const paths: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (
        url.pathname ===
        "/2.0/repositories/field-team/field-notes/refs/branches/release%2Fios-1.8.1"
      )
        return Response.json({ merge_strategies: ["rebase_merge", "merge_commit"] });
      return Response.json({ type: "error" }, { status: 404 });
    });
    const forge = new BitbucketForge(
      {
        kind: "bitbucket",
        host: "bitbucket.org",
        owner: "field-team",
        name: "field-notes",
        dir: "",
      },
      {
        token: async () => "ATATT3xFfGF0disposable_test-key=0A1B2C3D",
        apiBaseUrl: "https://api.bitbucket.org/2.0",
        fetch: fetcher,
      },
    );
    const way = await wayToSend(forge, {
      number: 7,
      url: null,
      branch: "backports/ios",
      base: "release/ios-1.8.1",
      headSha: "4f1c2a9be07d3c55a1e8b2f06d9c4a7e3b5d1f20",
    });
    expect(way).toBe("rebase");
    expect(paths).toEqual([
      "/2.0/repositories/field-team/field-notes/refs/branches/release%2Fios-1.8.1",
    ]);
  });
});
