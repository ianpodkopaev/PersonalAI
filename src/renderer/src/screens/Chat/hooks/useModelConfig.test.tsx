import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useModelConfig } from "./useModelConfig";

let discovered: { models: string[]; status: string } = {
  models: [],
  status: "unsupported",
};

vi.mock("../../../hooks/useDiscoveredModels", () => ({
  useDiscoveredModels: () => discovered,
}));

vi.mock("../../../components/useI18n", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

interface SavedModel {
  id: string;
  name: string;
  provider: string;
  model: string;
  baseUrl: string;
  createdAt: number;
}

function Harness(): React.JSX.Element {
  const { modelGroups } = useModelConfig();
  const labels = modelGroups.flatMap((group) =>
    group.models.map((model) => model.label),
  );
  return <output data-testid="models">{JSON.stringify(labels)}</output>;
}

// Exposes the grouping shape (header brand + each model's routing provider) so a
// test can assert brand grouping without changing routing.
function GroupHarness(): React.JSX.Element {
  const { modelGroups } = useModelConfig();
  const shape = modelGroups.map((g) => ({
    provider: g.provider,
    label: g.providerLabel,
    models: g.models.map((m) => ({
      model: m.model,
      provider: m.provider,
      baseUrl: m.baseUrl,
    })),
  }));
  return <output data-testid="groups">{JSON.stringify(shape)}</output>;
}

describe("useModelConfig", () => {
  let savedModels: SavedModel[];
  let emitModelLibraryChanged: (() => void) | null;

  beforeEach(() => {
    savedModels = [
      {
        id: "codex-gpt-55",
        name: "Codex CLI GPT-5.5",
        provider: "codex-cli",
        model: "gpt-5.5",
        baseUrl: "",
        createdAt: 1,
      },
    ];
    emitModelLibraryChanged = null;
    discovered = { models: [], status: "unsupported" };

    Object.defineProperty(window, "hermesAPI", {
      configurable: true,
      value: {
        getModelConfig: vi.fn(async () => ({
          provider: "codex-cli",
          model: "gpt-5.5",
          baseUrl: "",
        })),
        listModels: vi.fn(async () => savedModels),
        onConnectionConfigChanged: vi.fn(() => vi.fn()),
        onModelLibraryChanged: vi.fn((callback: () => void) => {
          emitModelLibraryChanged = callback;
          return vi.fn();
        }),
        setModelConfig: vi.fn(async () => true),
      },
    });
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, "hermesAPI");
  });

  it("reloads the chat picker when the model library changes", async () => {
    savedModels = [
      {
        id: "qwen3-8b",
        name: "Qwen3 8B",
        provider: "ollama",
        model: "qwen3:8b",
        baseUrl: "",
        createdAt: 1,
      },
    ];

    render(<Harness />);

    await waitFor(() => {
      expect(screen.getByTestId("models")).toHaveTextContent("Qwen3 8B");
    });

    savedModels = [
      ...savedModels,
      {
        id: "llama32-3b",
        name: "Llama 3.2 3B",
        provider: "ollama",
        model: "llama3.2:3b",
        baseUrl: "",
        createdAt: 2,
      },
    ];

    await act(async () => {
      emitModelLibraryChanged?.();
    });

    await waitFor(() => {
      expect(screen.getByTestId("models")).toHaveTextContent("Llama 3.2 3B");
    });
  });

  it("lists local Ollama models only and drops every other provider", async () => {
    savedModels = [
      {
        id: "qwen3-8b",
        name: "Qwen3 8B",
        provider: "ollama",
        model: "qwen3:8b",
        baseUrl: "",
        createdAt: 1,
      },
      {
        id: "custom-127-qwen",
        name: "qwen3.8-128k:latest",
        provider: "custom",
        model: "qwen3.8-128k:latest",
        baseUrl: "http://127.0.0.1:11434/v1",
        createdAt: 2,
      },
      {
        id: "ollama-local-gemma",
        name: "gemma4-128k:latest",
        provider: "ollama-local",
        model: "gemma4-128k:latest",
        baseUrl: "http://127.0.0.1:11434/v1",
        createdAt: 3,
      },
      {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        provider: "deepseek",
        model: "deepseek-v4-pro",
        baseUrl: "",
        createdAt: 4,
      },
      {
        id: "ollama-cloud-qwen",
        name: "Ollama Cloud · qwen3-coder",
        provider: "ollama-cloud",
        model: "qwen3-coder",
        baseUrl: "https://ollama.com/v1",
        createdAt: 5,
      },
    ];

    render(<Harness />);

    await waitFor(() => {
      expect(screen.getByTestId("models")).toHaveTextContent("Qwen3 8B");
    });
    const shown = screen.getByTestId("models").textContent || "";
    expect(shown).toContain("qwen3.8-128k:latest");
    expect(shown).toContain("gemma4-128k:latest");
    expect(shown).not.toContain("DeepSeek V4 Pro");
    expect(shown).not.toContain("Ollama Cloud");
  });

  it("groups every local Ollama storage shape under the Ollama brand and routes it as custom with its endpoint", async () => {
    savedModels = [
      {
        id: "custom-127-qwen",
        name: "qwen3.8-128k:latest",
        provider: "custom",
        model: "qwen3.8-128k:latest",
        baseUrl: "http://127.0.0.1:11434/v1",
        createdAt: 1,
      },
      {
        id: "ollama-local-gemma",
        name: "gemma4-128k:latest",
        provider: "ollama-local",
        model: "gemma4-128k:latest",
        baseUrl: "http://127.0.0.1:11434/v1",
        createdAt: 2,
      },
      {
        id: "native-ollama",
        name: "qwen3:8b",
        provider: "ollama",
        model: "qwen3:8b",
        baseUrl: "",
        createdAt: 3,
      },
    ];

    render(<GroupHarness />);

    await waitFor(() => {
      const groups = JSON.parse(
        screen.getByTestId("groups").textContent || "[]",
      );
      expect(groups).toHaveLength(1);
      expect(groups[0].provider).toBe("ollama");
      // Routing is always `custom` + the endpoint: the agent aliases `ollama`
      // to `custom` and ignores unknown `ollama-local` slugs, so a bare slug
      // kept the previous provider live. A blank URL falls back to the
      // canonical local endpoint.
      expect(groups[0].models).toEqual([
        {
          model: "qwen3.8-128k:latest",
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
        },
        {
          model: "gemma4-128k:latest",
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
        },
        {
          model: "qwen3:8b",
          provider: "custom",
          baseUrl: "http://localhost:11434/v1",
        },
      ]);
    });
  });

  it("lists live Ollama models that are not in the saved library yet", async () => {
    savedModels = [
      {
        id: "qwen3.6",
        name: "qwen3.6-128k:256k",
        provider: "custom",
        model: "qwen3.6-128k:256k",
        baseUrl: "http://127.0.0.1:11434/v1",
        createdAt: 1,
      },
    ];
    discovered = {
      models: ["qwen3.6-128k:256k", "fresh-pull:latest"],
      status: "ok",
    };

    render(<GroupHarness />);

    await waitFor(() => {
      const groups = JSON.parse(
        screen.getByTestId("groups").textContent || "[]",
      );
      expect(groups).toHaveLength(1);
      expect(groups[0].models).toEqual([
        {
          model: "qwen3.6-128k:256k",
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
        },
        // Pulled but not saved: appears live, routed at the same endpoint.
        {
          model: "fresh-pull:latest",
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
        },
      ]);
    });
  });
});
