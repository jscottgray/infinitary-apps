import { describe, expect, it, vi } from "vitest";
import { wayToSend } from "../../mergeWays";
import { GitHubForge } from "./githubForge";

// Intent: the requested merge uses the pull request's target rules and waits for required checks.
const head = "c7e9d1f3b5a79d1c7e2a4b6f8091a3c5e7d9f1b3";
const release = {
  number: 31,
  url: "https://github.com/acme/meter/pull/31",
  branch: "backports/ios",
  base: "release/ios-1.8.1",
  headSha: head,
  title: "fix(ios): preserve provenance",
};
type Call = { method: string; path: string; body?: unknown };
function setup(
  check: "success" | "failure" | "pending" | "missing" | "wrong-app",
  rulesStatus = 200,
  target = "release/ios-1.8.1",
  mergeableState = "clean",
  omitMethods = false,
) {
  const calls: Call[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (path === "/repos/acme/meter")
      return Response.json({
        default_branch: "main",
        allow_squash_merge: true,
        allow_merge_commit: true,
        allow_rebase_merge: true,
      });
    if (path === "/repos/acme/meter/pulls/31" && method === "GET")
      return Response.json({
        state: "open",
        base: { ref: target },
        head: { sha: head },
        mergeable: true,
        mergeable_state: mergeableState,
      });
    if (path === "/repos/acme/meter/rules/branches/main") {
      if (rulesStatus !== 200)
        return Response.json({ message: "No rules" }, { status: rulesStatus });
      return Response.json([
        { type: "merge_queue", ruleset_id: 1, parameters: { merge_method: "SQUASH" } },
        ...(omitMethods ? [{ type: "pull_request", ruleset_id: 1 }] : []),
      ]);
    }
    if (path === "/repos/acme/meter/rules/branches/release/ios-1.8.1") {
      if (rulesStatus !== 200)
        return Response.json({ message: "Forbidden" }, { status: rulesStatus });
      return Response.json([
        {
          type: "pull_request",
          ruleset_id: 2,
          parameters: { allowed_merge_methods: ["merge", "rebase"] },
        },
        {
          type: "required_status_checks",
          ruleset_id: 2,
          parameters: {
            required_status_checks: [{ context: "Release Provenance", integration_id: 15368 }],
          },
        },
      ]);
    }
    if (path.startsWith("/repos/acme/meter/rulesets/"))
      return Response.json({ name: "Protect branch", current_user_can_bypass: "never" });
    if (path === `/repos/acme/meter/commits/${head}/check-runs`)
      return Response.json({
        check_runs:
          check === "missing"
            ? []
            : [
                {
                  name: "Release Provenance",
                  status: check === "pending" ? "in_progress" : "completed",
                  conclusion:
                    check === "pending" ? null : check === "wrong-app" ? "success" : check,
                  app: { id: check === "wrong-app" ? 23 : 15368 },
                },
              ],
      });
    if (path === `/repos/acme/meter/commits/${head}/status`) return Response.json({ statuses: [] });
    if (path === "/repos/acme/meter/actions/runs")
      return Response.json({ total_count: 0, workflow_runs: [] });
    if (method === "PUT" && path === "/repos/acme/meter/pulls/31/merge-async")
      return Response.json({
        status: "merged",
        details: { sha: "4d6f8a0c1e3a5c7e9b1d3f5a7c9e1b3d5f7a9c2b" },
      });
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  const forge = new GitHubForge(
    { kind: "github", host: "github.com", owner: "acme", name: "meter", dir: "/code/meter" },
    { token: async () => "gho_disposable-test-token", fetch: fetcher },
  );
  const send = async (change = release) =>
    forge.putIn(change, change.headSha, await wayToSend(forge, change));
  return { calls, send };
}
describe("a pull request's target merge rules", () => {
  it("sends a permitted non-squash merge for the release target", async () => {
    const { calls, send } = setup("success");
    await send();
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
      sha: head,
      merge_method: "rebase",
    });
  });
  it.each(["missing", "pending", "failure", "wrong-app"] as const)(
    "sends nothing when a required check is %s",
    async (check) => {
      const { calls, send } = setup(check);
      await expect(send()).rejects.toMatchObject({ failure: "refused" });
      expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
    },
  );
  it("keeps main's squash queue method", async () => {
    const { calls, send } = setup("success", 200, "main");
    await send({ ...release, base: "main" });
    expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({
      sha: head,
      merge_method: "squash",
    });
  });
  it.each(["unstable", "has_hooks"])("accepts GitHub's mergeable %s readiness", async (state) => {
    const { calls, send } = setup("success", 200, "release/ios-1.8.1", state);
    await send();
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
      sha: head,
      merge_method: "rebase",
    });
  });
  it("sends nothing when GitHub says the release target is blocked", async () => {
    const { calls, send } = setup("success", 200, "release/ios-1.8.1", "blocked");
    await expect(send()).rejects.toMatchObject({ failure: "refused" });
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });
  it("sends nothing if the pull request was retargeted", async () => {
    const { calls, send } = setup("success", 200, "main");
    await expect(send()).rejects.toMatchObject({ failure: "refused" });
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });
  it("keeps the default branch route when a pull request rule omits methods", async () => {
    const { calls, send } = setup("success", 200, "main", "clean", true);
    await send({ ...release, base: "main" });
    expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({
      sha: head,
      merge_method: "squash",
    });
  });
  it.each([403, 404])("preserves the default branch route when rules answer %s", async (status) => {
    const { calls, send } = setup("success", status, "main");
    await send({ ...release, base: "main" });
    expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({
      sha: head,
      merge_method: "squash",
    });
  });
  it("treats a missing rules endpoint on another target as no rules", async () => {
    const { calls, send } = setup("success", 404);
    await send();
    expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({
      sha: head,
      merge_method: "squash",
    });
  });
  it("sends nothing when target rules cannot be read", async () => {
    const { calls, send } = setup("success", 403);
    await expect(send()).rejects.toMatchObject({ failure: "permission" });
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });
});
