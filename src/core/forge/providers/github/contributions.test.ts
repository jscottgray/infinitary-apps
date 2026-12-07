import { describe, expect, it } from "vitest";
import { ForgeContributionRefused } from "../../forge";
import { GitHubForge } from "./githubForge";

/** Approved change D: host fork facts and source identity determine where a contribution opens. */
const upstream = {
  id: 1296269,
  full_name: "octocat/Hello-World",
  clone_url: "https://github.com/octocat/Hello-World.git",
  owner: { id: 1 },
  permissions: { push: false },
  default_branch: "main",
  visibility: "public",
  private: false,
};
const fork = {
  ...upstream,
  id: 210,
  full_name: "contributor/renamed-fork",
  clone_url: "https://github.com/contributor/renamed-fork.git",
  owner: { id: 2 },
  permissions: { push: true },
  fork: true,
  parent: upstream,
  source: { id: upstream.id },
};
const head = "5a0874c2a566e422e3373b42c7e2c994cd3a5ab1";
/** GitHub's create answer at a project's open pull request limit, the same as for an unknown head. */
const limitRefusal = () =>
  new Response(
    JSON.stringify({
      message: "Not Found",
      documentation_url: "https://docs.github.com/rest/pulls/pulls#create-a-pull-request",
      status: "404",
    }),
    { status: 404 },
  );
/** Shaped as GitHub's issue list answers: pull requests carry `pull_request`, issues do not. */
const openPull = (number: number, draft = false) => ({
  number,
  html_url: `https://github.com/octocat/Hello-World/pull/${number}`,
  state: "open",
  draft,
  user: { login: "contributor" },
  pull_request: {
    url: `https://api.github.com/repos/octocat/Hello-World/pulls/${number}`,
    html_url: `https://github.com/octocat/Hello-World/pull/${number}`,
    merged_at: null,
  },
});
const openIssue = {
  number: 409,
  html_url: "https://github.com/octocat/Hello-World/issues/409",
  state: "open",
  user: { login: "contributor" },
};
const openByContributor = (page = 1) =>
  `/repos/octocat/Hello-World/issues?creator=contributor&state=open&per_page=100&page=${page}`;
/** A full page of the contributor's open issues, which hides any pull request on a later page. */
const issuePage = (page: number) =>
  Array.from({ length: 100 }, (_, index) => ({
    ...openIssue,
    number: 10_000 + page * 100 + index,
  }));

function fixture(
  source = false,
  token: () => Promise<string | undefined> = async () => "disposable-test-sign-in",
) {
  const calls: { path: string; method: string; body?: Record<string, unknown> }[] = [];
  const response = new Map<string, unknown>([
    ["/user", { id: fork.owner.id, login: "contributor" }],
    ["/repos/octocat/Hello-World", upstream],
    ["/repos/contributor/renamed-fork", fork],
    ["/repos/contributor/Hello-World", null],
    ["/user/repos?affiliation=owner&per_page=100&page=1", [fork]],
  ]);
  const forge = new GitHubForge(
    {
      kind: "github",
      host: "github.com",
      owner: "octocat",
      name: "Hello-World",
      dir: "",
      ...(source ? { source: { id: fork.id, fullName: fork.full_name } } : {}),
    },
    {
      token,
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname + new URL(String(input)).search;
        const method = init?.method ?? "GET";
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        calls.push({ path, method, ...(body ? { body } : {}) });
        const value = response.get(`${method} ${path}`) ?? response.get(path);
        if (value instanceof Response) return value.clone();
        if (value instanceof Error) throw value;
        if (value === undefined) throw new Error(`Unexpected host request: ${method} ${path}`);
        return new Response(JSON.stringify(value), {
          status: value === null ? 404 : method === "POST" ? 201 : 200,
        });
      },
    },
  );
  return { forge, calls, response };
}

describe("approved fork contribution route on GitHub", () => {
  // Regression: normal fork discovery takes one direct repository read, not a scan of every owned fork.
  it("checks the normal fork address before enumerating renamed forks", async () => {
    const { forge, response, calls } = fixture();
    response.set("/repos/contributor/Hello-World", {
      ...fork,
      full_name: "contributor/Hello-World",
      clone_url: "https://github.com/contributor/Hello-World.git",
    });
    expect(await forge.contributions.findFork()).toMatchObject({
      fullName: "contributor/Hello-World",
    });
    expect(calls.some((call) => call.path.startsWith("/user/repos"))).toBe(false);
  });

  // Regression: only an explicit host refusal may allow another fork-creation request.
  it.each([
    { status: 403, outcome: "failed" },
    { status: 502, outcome: "uncertain" },
  ])("classifies a $status fork-creation answer as $outcome", async ({ status, outcome }) => {
    const { forge, response } = fixture();
    response.set(
      "POST /repos/octocat/Hello-World/forks",
      new Response(
        JSON.stringify({
          message: status === 403 ? "Resource not accessible by integration" : "Bad gateway",
        }),
        { status },
      ),
    );
    await expect(forge.contributions.createFork()).rejects.toMatchObject({ outcome });
  });

  it("classifies an unreadable sign-in before transmission as a definite failed attempt", async () => {
    const { forge, calls } = fixture(false, async () => {
      throw new Error("The saved sign-in is unavailable");
    });
    await expect(forge.contributions.createFork()).rejects.toMatchObject({
      outcome: "failed",
      failure: "transient",
    });
    expect(calls).toHaveLength(0);
  });

  it("retains an uncertain outcome when the fork-creation connection fails", async () => {
    const { forge, response } = fixture();
    response.set(
      "POST /repos/octocat/Hello-World/forks",
      new Error("Connection closed after request transmission"),
    );
    await expect(forge.contributions.createFork()).rejects.toMatchObject({ outcome: "uncertain" });
  });

  it("reads an imported owned fork's parent and finds a renamed owned fork without creating another", async () => {
    const { forge, response, calls } = fixture();
    const facts = await forge.contributions.inspect();
    expect(facts).toMatchObject({ canPush: false, owned: false, project: { id: upstream.id } });
    expect(await forge.contributions.findFork()).toEqual({
      id: fork.id,
      fullName: fork.full_name,
      origin: fork.clone_url,
    });
    response.set("/repos/octocat/Hello-World", fork);
    expect(await forge.contributions.inspect()).toMatchObject({
      owned: true,
      parent: { id: upstream.id },
    });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("opens upstream using the fork's owner and repository, reads its branch, and keeps pictures local", async () => {
    const { forge, response, calls } = fixture(true);
    const branch = "contribute/fix";
    response.set(`/repos/contributor/renamed-fork/git/ref/heads/${encodeURIComponent(branch)}`, {
      object: { type: "commit", sha: head },
    });
    response.set("POST /repos/octocat/Hello-World/pulls", {
      number: 12,
      html_url: "https://github.com/octocat/Hello-World/pull/12",
      title: "fix: correct the example",
      body: "Contribution story",
      head: { sha: head, ref: branch, repo: { full_name: fork.full_name } },
      base: { ref: upstream.default_branch },
    });
    expect(await forge.branchHead(branch)).toBe(head);
    const opened = await forge.openChange({
      branch,
      title: "fix: correct the example",
      body: "Contribution story",
    });
    expect(opened).toMatchObject({ number: 12, headSha: head, branch });
    expect(calls.find((call) => call.method === "POST")).toMatchObject({
      path: "/repos/octocat/Hello-World/pulls",
      body: {
        head: `contributor:${branch}`,
        head_repo: "renamed-fork",
        base: upstream.default_branch,
      },
    });
    expect(await forge.storyDestination()).toMatchObject({
      projectId: upstream.id,
      media: "card-only",
    });
  });

  // Regression: a pushed contribution refused with 404 was answered with "push your branch first".
  it("names the sign-in's open pull requests when the original project refuses a pushed fork branch", async () => {
    const { forge, response, calls } = fixture(true);
    const branch = "contribute/fix";
    response.set(`/repos/contributor/renamed-fork/git/ref/heads/${encodeURIComponent(branch)}`, {
      object: { type: "commit", sha: head },
    });
    response.set("POST /repos/octocat/Hello-World/pulls", limitRefusal());
    response.set(openByContributor(), [
      openPull(801),
      openPull(794),
      openIssue,
      openPull(603, true),
    ]);
    const refused = await forge
      .openChange({ branch, title: "fix: correct the example", body: "Contribution story" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ForgeContributionRefused);
    expect(refused).toMatchObject({
      outcome: "failed",
      failure: "refused",
      open: {
        pulls: [
          { number: 801, url: "https://github.com/octocat/Hello-World/pull/801", draft: false },
          { number: 794, url: "https://github.com/octocat/Hello-World/pull/794", draft: false },
          { number: 603, url: "https://github.com/octocat/Hello-World/pull/603", draft: true },
        ],
        complete: true,
      },
    });
    expect((refused as Error).message).toContain(
      `contributor/renamed-fork holds ${branch} at ${head}`,
    );
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(1);
  });

  // Review: a first page of newer issues hid open pull requests, and an unread list ruled nothing out.
  it.each([
    { reading: "no open pull requests", pages: [[openIssue]], open: { pulls: [], complete: true } },
    {
      reading: "a pull request past a full page of issues",
      pages: [issuePage(1), [openPull(801)]],
      open: {
        pulls: [
          { number: 801, url: "https://github.com/octocat/Hello-World/pull/801", draft: false },
        ],
        complete: true,
      },
    },
    {
      reading: "more open issues than the bounded read takes",
      pages: Array.from({ length: 10 }, (_, index) => issuePage(index + 1)),
      open: { pulls: [], complete: false },
    },
    {
      reading: "an unreadable issue list",
      pages: [new Response("{}", { status: 403 })],
      open: undefined,
    },
  ])(
    "says what it read when the refused fork branch is pushed and the sign-in has $reading",
    async ({ pages, open }) => {
      const { forge, response, calls } = fixture(true);
      response.set(`/repos/contributor/renamed-fork/git/ref/heads/fix`, {
        object: { type: "commit", sha: head },
      });
      response.set("POST /repos/octocat/Hello-World/pulls", limitRefusal());
      pages.forEach((page, index) => {
        response.set(openByContributor(index + 1), page);
      });
      const refused = await forge
        .openChange({
          branch: "fix",
          title: "fix: correct the example",
          body: "Contribution story",
        })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ForgeContributionRefused);
      expect((refused as ForgeContributionRefused).open).toEqual(open);
      expect(calls.filter((call) => call.method !== "GET")).toHaveLength(1);
    },
  );

  it("keeps the ordinary refusal when the fork does not hold the refused branch", async () => {
    const { forge, response, calls } = fixture(true);
    response.set("/repos/contributor/renamed-fork/git/ref/heads/fix", null);
    response.set("POST /repos/octocat/Hello-World/pulls", limitRefusal());
    const refused = await forge
      .openChange({ branch: "fix", title: "fix: correct the example", body: "Contribution story" })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ outcome: "failed", failure: "refused" });
    expect(refused).not.toBeInstanceOf(ForgeContributionRefused);
    expect(calls.some((call) => call.path.includes("/issues"))).toBe(false);
  });

  // Review: an unreadable fork branch was taken as missing and sent back to push.
  it.each([
    { reading: "a 502", answer: () => new Response('{"message":"Bad gateway"}', { status: 502 }) },
    {
      reading: "a 401",
      answer: () => new Response('{"message":"Bad credentials"}', { status: 401 }),
    },
    { reading: "a lost connection", answer: () => new Error("Connection reset") },
  ])(
    "does not call the refused fork branch missing when its read answers $reading",
    async ({ answer }) => {
      const { forge, response, calls } = fixture(true);
      response.set("/repos/contributor/renamed-fork/git/ref/heads/fix", answer());
      response.set("POST /repos/octocat/Hello-World/pulls", limitRefusal());
      const refused = await forge
        .openChange({
          branch: "fix",
          title: "fix: correct the example",
          body: "Contribution story",
        })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ForgeContributionRefused);
      expect((refused as ForgeContributionRefused).open).toBeUndefined();
      expect(calls.filter((call) => call.method !== "GET")).toHaveLength(1);
    },
  );

  it("does not confuse another fork's identically named branch with this contribution", async () => {
    const { forge, response } = fixture(true);
    const path = "/repos/octocat/Hello-World/pulls?head=contributor%3Afix&state=open&per_page=1";
    response.set(path, [
      {
        number: 1,
        head: { sha: head, ref: "fix", repo: { full_name: "contributor/different-project" } },
      },
    ]);
    expect(await forge.changeFor("fix")).toBeNull();
  });
  it("cannot merge through a source-bound provider", async () => {
    const { forge, calls } = fixture(true);
    const change = { branch: "contribute/fix", number: 12, url: null, headSha: head };
    await expect(forge.putIn(change, head, "squash")).rejects.toMatchObject({
      failure: "permission",
    });
    await expect(forge.putInSkippingRules(change, head)).rejects.toMatchObject({
      failure: "permission",
    });
    expect(calls).toEqual([]);
  });
});
