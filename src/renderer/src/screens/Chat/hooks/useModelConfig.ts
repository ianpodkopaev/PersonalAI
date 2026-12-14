import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PROVIDERS, displayBrandFromConfig } from "../../../constants";
import { useDiscoveredModels } from "../../../hooks/useDiscoveredModels";
import { useI18n } from "../../../components/useI18n";
import type { ModelGroup } from "../types";

const OLLAMA_CLOUD_PROVIDER = "ollama-cloud";
/** Canonical local Ollama OpenAI-compatible endpoint (mirrors constants.ts / provider-registry.ts). */
const OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434/v1";

/**
 * The chat picker intentionally offers local Ollama models only. Every other
 * provider stays configured (keys, model library) but is not listed here;
 * manage those from the Providers screen.
 *
 * Ollama endpoints get saved several ways: native slugs (`ollama`,
 * `ollama-local`) and OpenAI-compatible `custom` rows whose base URL points at
 * the Ollama port (often `127.0.0.1` rather than `localhost`, which the
 * display-brand reverse map does not cover). `ollama-cloud` is remote and is
 * deliberately excluded.
 */
function isLocalOllamaModel(model: {
  provider: string;
  baseUrl?: string;
}): boolean {
  const provider = (model.provider || "").toLowerCase();
  if (provider === OLLAMA_CLOUD_PROVIDER) return false;
  if (provider === "ollama" || provider === "ollama-local") return true;
  try {
    return new URL(model.baseUrl || "").port === "11434";
  } catch {
    return false;
  }
}

/**
 * Named providers (deepseek, groq, anthropic, …) have a hardcoded canonical
 * base_url in hermes-agent's PROVIDER_REGISTRY, so a stored `baseUrl` on those
 * entries can be stale and would misroute the request. Keep the baseUrl only
 * for `custom` and `ollama-cloud` entries, where it is authoritative; clear it
 * otherwise so the backend falls back to the provider's canonical URL. Shared
 * by `selectModel` and the chat-screen session override so they can't drift.
 */
export function effectiveOverrideBaseUrl(
  provider: string,
  baseUrl: string,
): string {
  return provider === "custom" || provider === OLLAMA_CLOUD_PROVIDER
    ? baseUrl
    : "";
}

interface SavedModelForPicker {
  provider: string;
  model: string;
  name: string;
  baseUrl?: string;
}

interface UseModelConfigResult {
  currentModel: string;
  currentProvider: string;
  currentBaseUrl: string;
  modelGroups: ModelGroup[];
  displayModel: string;
  reload: () => Promise<void>;
  selectModel: (
    provider: string,
    model: string,
    baseUrl: string,
    options?: { persist?: boolean },
  ) => Promise<void>;
}

function groupModelsByProvider(models: SavedModelForPicker[]): ModelGroup[] {
  const groupMap = new Map<string, ModelGroup>();
  for (const m of models) {
    // Group by display brand so OpenAI-compatible providers stored as `custom`
    // (BelVEB-PersonalAI, Groq, …) show under their own header instead of the generic
    // "OpenAI Compatible / Local" bucket. Each model keeps its raw provider +
    // baseUrl below so selection/routing is unchanged. Local Ollama endpoints
    // always land on the Ollama brand.
    const localOllama = isLocalOllamaModel(m);
    const brand = localOllama
      ? "ollama"
      : displayBrandFromConfig(m.provider, m.baseUrl || "");
    if (!groupMap.has(brand)) {
      groupMap.set(brand, {
        provider: brand,
        providerLabel: PROVIDERS.labels[brand] || brand,
        models: [],
      });
    }
    groupMap.get(brand)!.models.push({
      // Local Ollama routes as `custom` + explicit endpoint (the agent only
      // aliases `ollama` to `custom`; `ollama-local`-style slugs are unknown
      // and would silently keep the previous provider).
      provider: localOllama ? "custom" : m.provider,
      model: m.model,
      label: m.name,
      baseUrl: localOllama
        ? m.baseUrl || OLLAMA_DEFAULT_BASE_URL
        : m.baseUrl || "",
    });
  }
  return Array.from(groupMap.values());
}

export function useModelConfig(profile?: string): UseModelConfigResult {
  const { t } = useI18n();
  const [currentModel, setCurrentModel] = useState("");
  const [currentProvider, setCurrentProvider] = useState("auto");
  const [currentBaseUrl, setCurrentBaseUrl] = useState("");
  const [modelGroups, setModelGroups] = useState<ModelGroup[]>([]);
  const [savedModels, setSavedModels] = useState<SavedModelForPicker[]>([]);
  const loadSeqRef = useRef(0);

  const modelsForPicker = useMemo(
    () => savedModels.filter(isLocalOllamaModel),
    [savedModels],
  );

  // Discover the local Ollama server's installed models so a freshly pulled
  // model appears without adding it to the library first. Query the endpoint
  // the saved rows already use (usually 127.0.0.1), falling back to the
  // canonical local one. The main process caches results for 5 minutes.
  const localOllamaBaseUrl = useMemo(() => {
    const fromSaved = savedModels.find(
      (m) => isLocalOllamaModel(m) && m.baseUrl,
    )?.baseUrl;
    if (fromSaved) return fromSaved;
    if (
      currentBaseUrl &&
      isLocalOllamaModel({ provider: currentProvider, baseUrl: currentBaseUrl })
    ) {
      return currentBaseUrl;
    }
    return OLLAMA_DEFAULT_BASE_URL;
  }, [savedModels, currentBaseUrl, currentProvider]);

  const ollamaDiscovery = useDiscoveredModels({
    provider: "ollama",
    baseUrl: localOllamaBaseUrl,
    profile,
    enabled: true,
  });

  const modelsForPickerWithLive = useMemo(() => {
    const saved = modelsForPicker;
    if (
      ollamaDiscovery.status !== "ok" ||
      ollamaDiscovery.models.length === 0
    ) {
      return saved;
    }
    const known = new Set(saved.map((m) => m.model));
    const live: SavedModelForPicker[] = ollamaDiscovery.models
      .filter((model) => !known.has(model))
      .map((model) => ({
        provider: "custom",
        model,
        name: model,
        baseUrl: localOllamaBaseUrl,
      }));
    return live.length > 0 ? [...saved, ...live] : saved;
  }, [
    modelsForPicker,
    ollamaDiscovery.models,
    ollamaDiscovery.status,
    localOllamaBaseUrl,
  ]);

  const reload = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    const [mc, savedModels] = await Promise.all([
      window.hermesAPI.getModelConfig(profile),
      window.hermesAPI.listModels(),
    ]);
    if (seq !== loadSeqRef.current) return;
    setCurrentModel(mc.model);
    setCurrentProvider(mc.provider);
    setCurrentBaseUrl(mc.baseUrl);
    setSavedModels(savedModels);
  }, [profile]);

  // Initial load + reload whenever the profile changes (canonical
  // load-on-mount; setState happens inside `reload` via an awaited IPC call).
  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    setModelGroups(groupModelsByProvider(modelsForPickerWithLive));
  }, [modelsForPickerWithLive]);

  useEffect(() => {
    return window.hermesAPI.onConnectionConfigChanged(() => {
      setModelGroups([]);
      void reload();
    });
  }, [reload]);

  useEffect(() => {
    return window.hermesAPI.onModelLibraryChanged(() => {
      void reload();
    });
  }, [reload]);

  const selectModel = useCallback(
    async (
      provider: string,
      model: string,
      baseUrl: string,
      { persist = true }: { persist?: boolean } = {},
    ): Promise<void> => {
      const effectiveBaseUrl = effectiveOverrideBaseUrl(provider, baseUrl);
      setCurrentModel(model);
      setCurrentProvider(provider);
      setCurrentBaseUrl(effectiveBaseUrl);
      // Session-only selection: update local state only, do not write to
      // config.yaml so the global default model is preserved (issue #688).
      // Advance the sequence counter so any in-flight reload() triggered by
      // onConnectionConfigChanged / onModelLibraryChanged cannot clobber the
      // session-scoped selection with the persisted value.
      if (!persist) {
        ++loadSeqRef.current;
        return;
      }
      const seq = ++loadSeqRef.current;
      try {
        await window.hermesAPI.setModelConfig(
          provider,
          model,
          effectiveBaseUrl,
          profile,
        );
        const mc = await window.hermesAPI.getModelConfig(profile);
        if (seq !== loadSeqRef.current) return;
        setCurrentModel(mc.model);
        setCurrentProvider(mc.provider);
        setCurrentBaseUrl(mc.baseUrl);
      } catch (err) {
        if (seq === loadSeqRef.current) await reload();
        throw err;
      }
    },
    [profile, reload],
  );

  const displayModel = useMemo(
    () =>
      currentModel
        ? currentModel.split("/").pop() || currentModel
        : currentProvider === "auto"
          ? t("chat.auto")
          : t("chat.noModel"),
    [currentModel, currentProvider, t],
  );

  return {
    currentModel,
    currentProvider,
    currentBaseUrl,
    modelGroups,
    displayModel,
    reload,
    selectModel,
  };
}
