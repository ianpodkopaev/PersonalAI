import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
} {
  const api = {
    setEnv: vi.fn().mockResolvedValue(true),
    setModelConfig: vi.fn().mockResolvedValue(true),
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
});
