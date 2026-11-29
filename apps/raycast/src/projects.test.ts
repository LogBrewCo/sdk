import { describe, expect, test } from "bun:test";
import type { Project } from "./api";
import { projectChoice } from "./projects";

const projects: readonly Project[] = [
  { id: "project-1", name: "Checkout" },
  { id: "project-2", name: "Website" },
];

describe("projectChoice", () => {
  test("keeps the picker and falls back to all projects when the saved one is gone", () => {
    expect(projectChoice({ kind: "ok", value: projects }, "project-gone")).toEqual({
      choices: projects,
      projectId: "",
    });
  });

  test("keeps a saved project that still exists", () => {
    expect(projectChoice({ kind: "ok", value: projects }, "project-2")).toEqual({
      choices: projects,
      projectId: "project-2",
    });
    expect(projectChoice({ kind: "ok", value: projects }, "")).toEqual({ choices: projects, projectId: "" });
  });

  test("keeps the saved project until the project list answers", () => {
    expect(projectChoice(undefined, "project-2")).toEqual({ choices: [], projectId: "project-2" });
    expect(projectChoice({ failure: "offline", kind: "failed" }, "project-2")).toEqual({
      choices: [],
      projectId: "project-2",
    });
  });
});
