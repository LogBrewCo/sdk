import { describe, expect, mock, test } from "bun:test";

const launch = { failure: new Error("Search Issues is disabled") };
const huds: string[] = [];

await mock.module("@raycast/api", () => ({
  LaunchType: { UserInitiated: "userInitiated" },
  launchCommand: async (): Promise<void> => {
    await Promise.resolve();
    throw launch.failure;
  },
  showHUD: async (title: string): Promise<void> => {
    await Promise.resolve();
    huds.push(title);
  },
}));

const { openSearchIssues } = await import("./launch");

describe("openSearchIssues", () => {
  test("shows a HUD when Raycast cannot open Search Issues from the menu bar", async () => {
    await openSearchIssues();
    expect(huds).toEqual(["Search Issues is off. Turn it on in Raycast Settings."]);
  });
});
