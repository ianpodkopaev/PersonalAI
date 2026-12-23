import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type React from "react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DASHSCOPE_BASE_URL } from "../../constants";
import Setup from "./Setup";

vi.mock("../../components/useI18n", () => ({
  useI18n: () => ({
    t: (key: string): string => key,
  }),
}));

vi.mock("../../components/common/BrandLogo", () => ({
  default: ({ provider }: { provider: string }): React.JSX.Element => (
    <span data-testid={`brand-${provider}`} />
  ),
}));

vi.mock("../../components/VerifyWarningBanner", () => ({
  default: (): React.JSX.Element => <div data-testid="verify-warning" />,
}));

function installHermesAPI(): {
  setEnv: ReturnType<typeof vi.fn>;
  setModelConfig: ReturnType<typeof vi.fn>;
  getModelConfig: ReturnType<typeof vi.fn>;
} {
  const api = {
    setEnv: vi.fn().mockResolvedValue(true),
    setModelConfig: vi.fn().mockResolvedValue(true),
    getModelConfig: vi
      .fn()
      .mockResolvedValue({ provider: "auto", model: "", baseUrl: "" }),
    openExternal: vi.fn(),
  };
  Object.defineProperty(window, "hermesAPI", {
    configurable: true,
    value: api,
  });
  return api;
}

describe("Setup", () => {
  // @lat: [[provider-setup#Provider setup#Setup profile credentials]]
  it.each(["work", "default"])(
    "saves DashScope credentials to setup profile %s",
    async (profile) => {
      const api = installHermesAPI();
      const onComplete = vi.fn();
      render(
        <Setup profile={profile} onComplete={onComplete} autoSkip={false} />,
      );

      fireEvent.click(screen.getByText("Alibaba DashScope"));
      fireEvent.change(screen.getByPlaceholderText("sk-..."), {
        target: { value: "sk-dashscope" },
      });
      fireEvent.click(screen.getByText("setup.continue"));

      await waitFor(() => {
        expect(api.setEnv).toHaveBeenCalledWith(
          "DASHSCOPE_API_KEY",
          "sk-dashscope",
          profile,
        );
      });
      expect(api.setModelConfig).toHaveBeenCalledWith(
        "alibaba",
        "",
        DEFAULT_DASHSCOPE_BASE_URL,
        profile,
      );
      expect(onComplete).toHaveBeenCalled();
    },
  );

  // @lat: [[provider-setup#Provider setup#Auto local Ollama skip#Configures on mount]]
  it("configures the local Ollama server and skips provider selection", async () => {
    const api = installHermesAPI();
    const onComplete = vi.fn();
    render(<Setup onComplete={onComplete} />);

    await waitFor(() => {
      expect(api.setModelConfig).toHaveBeenCalledWith(
        "custom",
        "",
        "http://localhost:11434/v1",
        undefined,
      );
    });
    expect(onComplete).toHaveBeenCalledOnce();
    expect(screen.queryByText("setup.providerCards.local.name")).toBeNull();
  });

  // @lat: [[provider-setup#Provider setup#Auto local Ollama skip#Falls back to the form on failure]]
  it("keeps the provider form when the automatic configuration fails", async () => {
    const api = installHermesAPI();
    api.setModelConfig.mockRejectedValueOnce(new Error("disk full"));
    const onComplete = vi.fn();
    render(<Setup onComplete={onComplete} />);

    await waitFor(() => expect(screen.getByText("setup.saveFailed")));
    expect(onComplete).not.toHaveBeenCalled();
    expect(screen.getByText("setup.continue")).toBeTruthy();
  });

  // @lat: [[embedded-runtime#Bundled Ollama server#Setup download prompt]]
  it("offers the local model download for a thin bundle with an empty store", async () => {
    const api = installHermesAPI() as ReturnType<typeof installHermesAPI> & {
      getLocalModelStatus: ReturnType<typeof vi.fn>;
      onLocalModelPullProgress: ReturnType<typeof vi.fn>;
      pullLocalModel: ReturnType<typeof vi.fn>;
      cancelLocalModelPull: ReturnType<typeof vi.fn>;
    };
    let emitProgress: ((p: unknown) => void) | undefined;
    let resolvePull:
      | ((v: { success: boolean; tag?: string }) => void)
      | undefined;
    api.getLocalModelStatus = vi.fn().mockResolvedValue({
      bundled: true,
      serverRunning: true,
      hasModels: false,
      models: [],
      defaultTag: "qwen2.5:3b",
    });
    api.onLocalModelPullProgress = vi.fn((cb: (p: unknown) => void) => {
      emitProgress = cb;
      return () => undefined;
    });
    api.pullLocalModel = vi.fn(
      () =>
        new Promise<{ success: boolean; tag?: string }>((resolve) => {
          resolvePull = resolve;
        }),
    );
    api.cancelLocalModelPull = vi.fn().mockResolvedValue(true);
    const onComplete = vi.fn();

    render(<Setup onComplete={onComplete} />);

    await waitFor(() =>
      expect(screen.getByText("setup.localModel.title")).toBeTruthy(),
    );
    expect(api.setModelConfig).not.toHaveBeenCalled();
    expect(
      (screen.getByLabelText("setup.localModel.modelLabel") as HTMLInputElement)
        .value,
    ).toBe("qwen2.5:3b");

    fireEvent.click(screen.getByText("setup.localModel.download"));
    await waitFor(() =>
      expect(api.pullLocalModel).toHaveBeenCalledWith("qwen2.5:3b", undefined),
    );

    act(() => {
      emitProgress?.({
        status: "pulling sha256:abc",
        total: 100,
        completed: 40,
        percent: 40,
      });
    });
    expect(screen.getByText("40%")).toBeTruthy();
    expect(screen.getByText("pulling sha256:abc")).toBeTruthy();

    await act(async () => {
      resolvePull?.({ success: true, tag: "qwen2.5:3b" });
    });

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(api.setModelConfig).toHaveBeenCalledWith(
      "custom",
      "qwen2.5:3b",
      "http://localhost:11434/v1",
      undefined,
    );
  });
});
