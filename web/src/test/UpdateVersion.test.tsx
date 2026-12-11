import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { UpdateCard } from "../components/UpdateCard.js";
import { mockApi } from "./mockApi.js";

describe("Updates card version", () => {
  it("shows the app version beside the running commit", async () => {
    mockApi({
      "/health": { status: "ok", uptime: 5, version: "2026.12.11" },
      "/api/system/update": {
        available: true,
        pending: null,
        status: { state: "idle", current: { sha: "abc1234", subject: "fix things" } },
        log: [],
      },
    });
    render(<UpdateCard />);
    await waitFor(() => expect(screen.getByText("abc1234")).toBeInTheDocument());
    expect(await screen.findByText(/version 2026\.12\.11/)).toBeInTheDocument();
  });
});
