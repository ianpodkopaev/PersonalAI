import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("./useI18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import LocalModelsSection from "./LocalModelsSection";

function installApi(
  overrides: Record<string, unknown> = {},
): Record<string, ReturnType<typeof vi.fn>> {
  const api: Record<string, ReturnType<typeof vi.fn>> = {
    getLocalModelStatus: vi.fn().mockResolvedValue({
      bundled: true,
      serverRunning: true,
      hasModels: true,
      models: [{ name: "qwen2.5:3b", size: 2 * 1024 * 1024 * 1024 }],
      defaultTag: "qwen2.5:3b",
    }),
    pullLocalModel: vi
      .fn()
      .mockResolvedValue({ success: true, tag: "qwen2.5:3b" }),
    cancelLocalModelPull: vi.fn().mockResolvedValue(true),
    deleteLocalModel: vi.fn().mockResolvedValue({ success: true }),
    onLocalModelPullProgress: vi.fn(() => () => undefined),
    onModelLibraryChanged: vi.fn(() => () => undefined),
    ...overrides,
  };
  Object.defineProperty(window, "hermesAPI", {
    configurable: true,
    value: api,
  });
  return api;
}

describe("LocalModelsSection", () => {
  // @lat: [[embedded-runtime#Bundled Ollama server#Model management panel]]
  it("lists installed local models with sizes and deletes after confirmation", async () => {
    const api = installApi();
    render(<LocalModelsSection />);

    await waitFor(() => expect(screen.getByText("qwen2.5:3b")).toBeTruthy());
    expect(screen.getByText("2.0 GB")).toBeTruthy();

    fireEvent.click(screen.getByText("setup.localModel.delete"));
    expect(screen.getByText("setup.localModel.deleteConfirm")).toBeTruthy();
    const confirmButtons = screen.getAllByText("setup.localModel.delete");
    await act(async () => {
      fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    });

    await waitFor(() =>
      expect(api.deleteLocalModel).toHaveBeenCalledWith(
        "qwen2.5:3b",
        undefined,
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText("setup.localModel.deleteConfirm")).toBeNull(),
    );
  });

  it("shows an inline confirmation error when deleting fails", async () => {
    const api = installApi({
      deleteLocalModel: vi
        .fn()
        .mockResolvedValue({ success: false, error: "model in use" }),
    });
    render(<LocalModelsSection />);
    await waitFor(() => expect(screen.getByText("qwen2.5:3b")).toBeTruthy());

    fireEvent.click(screen.getByText("setup.localModel.delete"));
    const confirmButtons = screen.getAllByText("setup.localModel.delete");
    await act(async () => {
      fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    });

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("model in use"),
    );
    expect(api.deleteLocalModel).toHaveBeenCalledOnce();
  });

  it("downloads a tag and renders streamed progress", async () => {
    let emitProgress: ((p: unknown) => void) | undefined;
    let resolvePull:
      | ((v: { success: boolean; tag?: string }) => void)
      | undefined;
    const api = installApi({
      getLocalModelStatus: vi.fn().mockResolvedValue({
        bundled: true,
        serverRunning: true,
        hasModels: false,
        models: [],
        defaultTag: "qwen2.5:3b",
      }),
      onLocalModelPullProgress: vi.fn((cb: (p: unknown) => void) => {
        emitProgress = cb;
        return () => undefined;
      }),
      pullLocalModel: vi.fn(
        () =>
          new Promise<{ success: boolean; tag?: string }>((resolve) => {
            resolvePull = resolve;
          }),
      ),
    });

    render(<LocalModelsSection profile="work" />);
    await waitFor(() =>
      expect(screen.getByText("setup.localModel.empty")).toBeTruthy(),
    );
    expect(
      (screen.getByLabelText("setup.localModel.modelLabel") as HTMLInputElement)
        .value,
    ).toBe("qwen2.5:3b");

    fireEvent.click(screen.getByText("setup.localModel.download"));
    await waitFor(() =>
      expect(api.pullLocalModel).toHaveBeenCalledWith("qwen2.5:3b", "work"),
    );

    act(() => {
      emitProgress?.({
        status: "pulling sha256:abc",
        total: 100,
        completed: 25,
        percent: 25,
      });
    });
    expect(screen.getByText("25%")).toBeTruthy();

    await act(async () => {
      resolvePull?.({ success: true, tag: "qwen2.5:3b" });
    });
    await waitFor(() =>
      expect(api.getLocalModelStatus).toHaveBeenCalledTimes(2),
    );
  });
});
