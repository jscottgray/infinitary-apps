import { describe, expect, it } from "vitest";
import { onGitHub, openPull } from "../../../tests/helpers/mergeReviewsHarness";
import type { ForgeChange } from "../forge";

// Intent: a reviewed pull request merges using its actual release target.
describe("merging a reviewed release pull request", () => {
  it("passes the reviewed target and source to merge method selection", async () => {
    const at = await onGitHub();
    at.host.pull = openPull({ base: "release/ios-1.8.1", headRepo: "x/y" });
    const review = await at.prepare();
    let read: ForgeChange | undefined;
    Object.assign(at.forge, {
      mergeWays: async (change: ForgeChange) => {
        read = change;
        return { squash: false, rebase: true, merge: true };
      },
    });
    const outcome = await at.service.reviews.mergeReview(at.task.id, review.id);
    expect(outcome.ok).toBe(true);
    expect(read).toMatchObject({ number: 23, base: "release/ios-1.8.1", headRepo: "x/y" });
  });
});
