import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import Welcome from "./Welcome";

vi.mock("../../components/useI18n", () => ({
  useI18n: () => ({ t: (key: string): string => key }),
}));

// @lat: [[external-memory-providers-tests#Welcome start action]]
it("keeps the welcome hero to a single primary start action", () => {
  const onStart = vi.fn();
  render(
    <Welcome
      error={null}
      connectionMode="local"
      onStart={onStart}
      onRecheck={vi.fn()}
      onSwitchToLocal={vi.fn()}
    />,
  );
  const actionNames = Array.from(
    document.querySelectorAll(".onboard-body button"),
  ).map((button) => button.textContent);
  expect(actionNames).toEqual(["welcome.getStarted"]);
  fireEvent.click(screen.getByRole("button", { name: "welcome.getStarted" }));
  expect(onStart).toHaveBeenCalledOnce();
});
