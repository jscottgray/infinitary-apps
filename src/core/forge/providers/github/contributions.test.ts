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
/** GitHub's ref read for a branch name that holds a tag object, not a commit. */
const tagRef = { ref: "refs/heads/fix", object: { type: "tag", sha: head } };
/** GitHub's redirect for a fork read by its old name, which the gateway does not follow. */
const movedRef = () =>
  new Response(null, {
    status: 301,
    headers: { location: `https://api.github.com/repositories/${fork.id}/git/ref/heads/fix` },
  });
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
const listedBy = "issues?creator=contributor&state=open&per_page=100";
/** GitHub's issue list read: its first page by the project's name, the rest where its Link header points. */
const openByContributor = (page = 1) =>
  page === 1
    ? `/repos/octocat/Hello-World/${listedBy}`
    : `/repositories/${upstream.id}/${listedBy}&page=${page}`;
/** One page of that list as GitHub answers it, naming the next and last pages while more remain. */
const listPage = (items: unknown[], page: number, last: number) =>
  new Response(JSON.stringify(items), {
    status: 200,
    headers:
      page < last
        ? {
            link: `<https://api.github.com${openByContributor(page + 1)}>; rel="next", <https://api.github.com${openByContributor(last)}>; rel="last"`,
          }
        : {},
  });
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
  /** Answers for a family of paths, read when no exact path above matches. */
  const answers: ((path: string) => Response | undefined)[] = [];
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
        // A path set to null answers 404, so only a path never set reads the answers.
        const key = response.has(`${method} ${path}`) ? `${method} ${path}` : path;
        const value = response.has(key)
          ? response.get(key)
          : answers.map((answer) => answer(path)).find((answered) => answered !== undefined);
        if (value instanceof Response) return value.clone();
        if (value instanceof Error) throw value;
        if (value === undefined) throw new Error(`Unexpected host request: ${method} ${path}`);
        return new Response(JSON.stringify(value), {
          status: value === null ? 404 : method === "POST" ? 201 : 200,
        });
      },
    },
  );
  return { forge, calls, response, answers };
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

  // GitHub answers its open pull request limit with the same 404 as an unknown head.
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
    expect((refused as Error).message).toContain(
      "#801 https://github.com/octocat/Hello-World/pull/801, #794 https://github.com/octocat/Hello-World/pull/794, #603 (draft) https://github.com/octocat/Hello-World/pull/603.",
    );
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(1);
  });

  // A list read only in part, or not at all, rules no pull request out.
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
      pages: Array.from({ length: 12 }, (_, index) => issuePage(index + 1)),
      open: { pulls: [], complete: false },
    },
    {
      reading: "a page that fails after one was read",
      pages: [[openPull(801)], new Response('{"message":"Bad gateway"}', { status: 502 })],
      open: {
        pulls: [
          { number: 801, url: "https://github.com/octocat/Hello-World/pull/801", draft: false },
        ],
        complete: false,
      },
    },
    {
      reading: "a next page outside GitHub's API",
      pages: [
        new Response(JSON.stringify([openPull(801)]), {
          headers: { link: `<https://example.com${openByContributor(2)}>; rel="next"` },
        }),
      ],
      open: {
        pulls: [
          { number: 801, url: "https://github.com/octocat/Hello-World/pull/801", draft: false },
        ],
        complete: false,
      },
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
        response.set(
          openByContributor(index + 1),
          page instanceof Response ? page : listPage(page, index + 1, pages.length),
        );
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

  it("names a pull request whose draft state the issue list does not give as not read", async () => {
    const { forge, response } = fixture(true);
    response.set("/repos/contributor/renamed-fork/git/ref/heads/fix", {
      object: { type: "commit", sha: head },
    });
    response.set("POST /repos/octocat/Hello-World/pulls", limitRefusal());
    const { draft: _unsaid, ...withoutDraft } = openPull(801);
    response.set(openByContributor(), [withoutDraft]);
    const refused = (await forge
      .openChange({ branch: "fix", title: "fix: correct the example", body: "Contribution story" })
      .catch((error: unknown) => error)) as ForgeContributionRefused;
    expect(refused.open?.pulls).toEqual([
      { number: 801, url: "https://github.com/octocat/Hello-World/pull/801", draft: undefined },
    ]);
    expect(refused.message).toContain(
      "#801 (draft state not read) https://github.com/octocat/Hello-World/pull/801",
    );
  });

  // docs/principles.md: a long list prints its count, its first names and the read that lists the rest.
  it.each([
    { reading: "read whole", rest: [], count: "12 total" },
    {
      reading: "a later page stopped",
      rest: [new Response('{"message":"Bad gateway"}', { status: 502 })],
      count: "12 read so far",
    },
  ])(
    "prints a long list of open pull requests $reading as its count, its first ten and the read that lists the rest",
    async ({ rest, count }) => {
      const { forge, response } = fixture(true);
      response.set("/repos/contributor/renamed-fork/git/ref/heads/fix", {
        object: { type: "commit", sha: head },
      });
      response.set("POST /repos/octocat/Hello-World/pulls", limitRefusal());
      const pulls = Array.from({ length: 12 }, (_, index) => openPull(901 + index));
      response.set(openByContributor(), listPage(pulls, 1, 1 + rest.length));
      rest.forEach((page, index) => {
        response.set(openByContributor(index + 2), page);
      });
      const refused = (await forge
        .openChange({
          branch: "fix",
          title: "fix: correct the example",
          body: "Contribution story",
        })
        .catch((error: unknown) => error)) as ForgeContributionRefused;
      expect(refused.open?.pulls).toHaveLength(12);
      expect(refused.message).toContain(`${count}, first 10:`);
      expect(refused.message).toContain("https://github.com/octocat/Hello-World/pull/910");
      expect(refused.message).not.toContain("https://github.com/octocat/Hello-World/pull/911");
      expect(refused.message).toContain(
        "GET /repos/octocat/Hello-World/issues?creator=contributor&state=open lists the rest",
      );
    },
  );

  it("reads an issue list page past the JSON cap again in smaller pages", async () => {
    const { forge, response, calls, answers } = fixture(true);
    response.set("/repos/contributor/renamed-fork/git/ref/heads/fix", {
      object: { type: "commit", sha: head },
    });
    response.set("POST /repos/octocat/Hello-World/pulls", limitRefusal());
    // GitHub's issue list carries each pull request's whole description.
    const pulls = Array.from({ length: 100 }, (_, index) => ({
      ...openPull(1000 + index),
      body: "Steps to reproduce the failure on a clean checkout. ".repeat(80),
    }));
    // GitHub answers whatever page size a read asks for, naming the next page while more remain.
    answers.push((path) => {
      const asked =
        /^\/(?:repos\/octocat\/Hello-World|repositories\/1296269)\/issues\?creator=contributor&state=open&per_page=(\d+)(?:&page=(\d+))?$/.exec(
          path,
        );
      if (!asked) return undefined;
      const size = Number(asked[1]);
      const page = Number(asked[2] ?? 1);
      const next = `https://api.github.com/repositories/${upstream.id}/issues?creator=contributor&state=open&per_page=${size}&page=${page + 1}`;
      return new Response(JSON.stringify(pulls.slice((page - 1) * size, page * size)), {
        headers: page * size < pulls.length ? { link: `<${next}>; rel="next"` } : {},
      });
    });
    const refused = (await forge
      .openChange({ branch: "fix", title: "fix: correct the example", body: "Contribution story" })
      .catch((error: unknown) => error)) as ForgeContributionRefused;
    expect(refused.open?.complete).toBe(true);
    expect(refused.open?.pulls.map((pull) => pull.number)).toEqual(
      pulls.map((pull) => pull.number),
    );
    const sizes = calls
      .filter((call) => call.path.includes("/issues?"))
      .map((call) => Number(/per_page=(\d+)/.exec(call.path)?.[1]));
    expect(sizes[0]).toBe(100);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes.slice(1))).toBeLessThan(100);
  });

  // Only GitHub's 404 says the branch is not there; any other answer leaves it unread.
  it.each([
    { reading: "a 404", answer: () => null, failure: "not-found" },
    {
      reading: "a 401",
      answer: () => new Response('{"message":"Bad credentials"}', { status: 401 }),
      failure: "sign-in",
    },
    {
      reading: "a 502",
      answer: () => new Response('{"message":"Bad gateway"}', { status: 502 }),
      failure: "transient",
    },
    {
      reading: "a page that is not JSON",
      answer: () => new Response("<html><body>Unicorn!</body></html>", { status: 200 }),
      failure: "transient",
    },
    { reading: "a ref that is not a commit", answer: () => tagRef, failure: "refused" },
    { reading: "a redirect", answer: () => movedRef(), failure: "refused" },
  ])("reads a fork branch answering $reading as $failure", async ({ answer, failure }) => {
    const { forge, response } = fixture(true);
    response.set("/repos/contributor/renamed-fork/git/ref/heads/fix", answer());
    await expect(forge.branchHead("fix")).rejects.toMatchObject({ failure });
  });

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

  it.each([
    { reading: "a 502", answer: () => new Response('{"message":"Bad gateway"}', { status: 502 }) },
    {
      reading: "a 401",
      answer: () => new Response('{"message":"Bad credentials"}', { status: 401 }),
    },
    { reading: "a lost connection", answer: () => new Error("Connection reset") },
    { reading: "a ref that is not a commit", answer: () => tagRef },
    { reading: "a redirect", answer: () => movedRef() },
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
