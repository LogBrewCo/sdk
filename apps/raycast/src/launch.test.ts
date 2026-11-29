import { describe, expect, mock, test } from "bun:test";

const launch = { failure: new Error("Search Issues is disabled") };
const toasts: unknown[] = [];

await mock.module("@raycast/api", () => ({
  LaunchType: { UserInitiated: "userInitiated" },
  launchCommand: async (): Promise<void> => {
    await Promise.resolve();
    throw launch.failure;
  },
}));
await mock.module("@raycast/utils", () => ({
  showFailureToast: async (shown: unknown, options: unknown): Promise<void> => {
    await Promise.resolve();
    toasts.push({ error: shown, options });
  },
}));

const { openSearchIssues } = await import("./launch");

describe("openSearchIssues", () => {
  test("shows a failure toast when Raycast cannot open Search Issues", async () => {
    await openSearchIssues();
    expect(toasts).toEqual([
      {
        error: launch.failure,
        options: {
          message: "Turn on Search Issues in Raycast Settings, then retry.",
          title: "Can't Open Search Issues",
        },
      },
    ]);
  });
});
