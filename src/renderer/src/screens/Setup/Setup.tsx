import { useEffect, useRef, useState } from "react";
import { ArrowRight, ExternalLink, Check } from "../../assets/icons";
import { PROVIDERS, LOCAL_PRESETS, DASHSCOPE_ENDPOINTS } from "../../constants";
import { useI18n } from "../../components/useI18n";
import VerifyWarningBanner from "../../components/VerifyWarningBanner";
import BrandLogo from "../../components/common/BrandLogo";
import { expectedEnvKeyForUrl } from "../../../../shared/url-key-map";
import type {
  LocalModelPullProgress,
  LocalModelStatus,
} from "../../../../shared/local-models";

const OLLAMA_BASE_URL =
  LOCAL_PRESETS.find((p) => p.id === "ollama")?.baseUrl ??
  "http://localhost:11434/v1";

interface SetupProps {
  onComplete: () => void;
  /** Active profile being configured; omitted means the default profile. */
  profile?: string;
  verifyWarning?: boolean;
  onReinstall?: () => void;
  onDismissVerifyWarning?: () => void;
  /** Skip provider selection and configure the local Ollama server. */
  autoSkip?: boolean;
}

function Setup({
  onComplete,
  profile,
  verifyWarning,
  onReinstall,
  onDismissVerifyWarning,
  autoSkip = true,
}: SetupProps): React.JSX.Element {
  const { t } = useI18n();
  const [selectedProvider, setSelectedProvider] = useState("local");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(OLLAMA_BASE_URL);
  const [modelName, setModelName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [showKey, setShowKey] = useState(false);
  // True once the automatic local-Ollama configuration is applied.
  const [autoConfigured, setAutoConfigured] = useState(!autoSkip);
  // Thin embedded bundle with an empty model store: stay on Setup and offer
  // the in-app download instead of completing into an empty chat picker.
  const [needsLocalModel, setNeedsLocalModel] = useState(false);
  const [localModelTag, setLocalModelTag] = useState("");
  const [localModelRunning, setLocalModelRunning] = useState(false);
  const [localModelProgress, setLocalModelProgress] =
    useState<LocalModelPullProgress | null>(null);
  const [localModelError, setLocalModelError] = useState("");
  const localModelRunningRef = useRef(false);
  localModelRunningRef.current = localModelRunning;
  const translateRef = useRef(t);

  useEffect(() => {
    translateRef.current = t;
  }, [t]);

  useEffect(() => {
    const unsubscribe = window.hermesAPI.onLocalModelPullProgress?.(
      (progress) => {
        if (localModelRunningRef.current) setLocalModelProgress(progress);
      },
    );
    return () => unsubscribe?.();
  }, []);

  // Configure the local Ollama server and continue without showing the
  // provider form. On failure the regular form stays so the user can fix it.
  useEffect(() => {
    if (autoConfigured) return;
    let cancelled = false;
    (async () => {
      setSaving(true);
      try {
        let localStatus: LocalModelStatus | null = null;
        try {
          localStatus =
            (await window.hermesAPI.getLocalModelStatus?.()) ?? null;
        } catch {
          localStatus = null;
        }
        if (cancelled) return;
        if (localStatus?.bundled && !localStatus.hasModels) {
          setLocalModelTag(localStatus.defaultTag);
          setNeedsLocalModel(true);
          setAutoConfigured(true);
          setSaving(false);
          return;
        }
        // Preserve a first-run preset (the embedded bundle seeds the first
        // local Ollama model before Setup runs) — auto-configure only fills
        // the provider/baseUrl when no model is selected yet.
        const current = await window.hermesAPI.getModelConfig(profile);
        await window.hermesAPI.setModelConfig(
          "custom",
          current?.model || "",
          OLLAMA_BASE_URL,
          profile,
        );
        if (cancelled) return;
        setAutoConfigured(true);
        onComplete();
      } catch {
        if (!cancelled) {
          // Show the regular form (defaulted to the local provider) so the
          // user can fix the configuration manually.
          setAutoConfigured(true);
          setError(translateRef.current("setup.saveFailed"));
          setSaving(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [autoConfigured, onComplete, profile]);

  async function downloadLocalModel(): Promise<void> {
    const tag = localModelTag.trim();
    if (!tag || localModelRunning) return;
    setLocalModelRunning(true);
    setLocalModelError("");
    setLocalModelProgress(null);
    try {
      const result = await window.hermesAPI.pullLocalModel(tag, profile);
      if (result.success) {
        await window.hermesAPI.setModelConfig(
          "custom",
          result.tag || tag,
          OLLAMA_BASE_URL,
          profile,
        );
        setLocalModelRunning(false);
        onComplete();
      } else if (result.error === "cancelled") {
        setLocalModelRunning(false);
        setLocalModelProgress(null);
      } else {
        setLocalModelRunning(false);
        setLocalModelError(
          result.error || translateRef.current("setup.localModel.failed"),
        );
      }
    } catch (err) {
      setLocalModelRunning(false);
      setLocalModelError(
        err instanceof Error
          ? err.message
          : translateRef.current("setup.localModel.failed"),
      );
    } finally {
      setLocalModelProgress(null);
    }
  }

  async function cancelLocalModelDownload(): Promise<void> {
    try {
      await window.hermesAPI.cancelLocalModelPull?.();
    } catch {
      /* the in-flight pull promise still settles */
    }
  }

  // While the automatic configuration runs, show only a brief saving state.
  if (!autoConfigured) {
    return (
      <div className="screen setup-screen">
        <div className="setup-panel">
          <h1 className="setup-title">{t("setup.title")}</h1>
          <p className="setup-subtitle">{t("setup.saving")}</p>
        </div>
      </div>
    );
  }

  if (needsLocalModel) {
    return (
      <div className="screen setup-screen">
        <div className="setup-panel">
          <h1 className="setup-title">{t("setup.localModel.title")}</h1>
          <p className="setup-subtitle">{t("setup.localModel.subtitle")}</p>
          <div className="setup-form">
            <label className="setup-label" htmlFor="setup-local-model-tag">
              {t("setup.localModel.modelLabel")}
            </label>
            <input
              id="setup-local-model-tag"
              className="input"
              type="text"
              value={localModelTag}
              onChange={(e) => {
                setLocalModelTag(e.target.value);
                setLocalModelError("");
              }}
              disabled={localModelRunning}
              autoFocus
            />
            <div className="setup-field-hint">{t("setup.localModel.hint")}</div>

            {localModelRunning && (
              <div className="local-model-progress" role="status">
                <div className="local-model-progress-line">
                  <span>
                    {localModelProgress?.status ||
                      t("setup.localModel.downloading")}
                  </span>
                  {localModelProgress?.percent !== undefined && (
                    <span>{localModelProgress.percent}%</span>
                  )}
                </div>
                <div className="local-model-progress-track">
                  <div
                    className={
                      localModelProgress?.percent !== undefined
                        ? "local-model-progress-fill"
                        : "local-model-progress-fill local-model-progress-fill--indeterminate"
                    }
                    style={
                      localModelProgress?.percent !== undefined
                        ? { width: `${localModelProgress.percent}%` }
                        : undefined
                    }
                  />
                </div>
              </div>
            )}

            {localModelError && (
              <div className="setup-error" role="alert">
                {localModelError}
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary setup-continue"
              disabled={localModelRunning || !localModelTag.trim()}
              onClick={() => void downloadLocalModel()}
            >
              {localModelRunning
                ? t("setup.localModel.downloading")
                : t("setup.localModel.download")}
              {!localModelRunning && <ArrowRight size={16} />}
            </button>
            {localModelRunning && (
              <button
                type="button"
                className="btn btn-secondary setup-local-model-cancel"
                onClick={() => void cancelLocalModelDownload()}
              >
                {t("setup.localModel.cancel")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const provider = PROVIDERS.setup.find((p) => p.id === selectedProvider)!;
  const isLocal = selectedProvider === "local";
  const isDashScope = selectedProvider === "alibaba";

  function applyLocalPreset(presetBaseUrl: string): void {
    setBaseUrl(presetBaseUrl);
  }

  // Setup prefers a LOCAL_PRESETS exact-URL match (so e.g. an LM Studio
  // preset's explicit `envKey` wins over URL pattern matching), then
  // falls back to the shared URL_KEY_MAP for known commercial hosts and
  // finally to `CUSTOM_API_KEY` for unknown URLs.
  function resolveCustomEnvKey(url: string): string {
    const preset = LOCAL_PRESETS.find((p) => p.baseUrl === url);
    if (preset?.envKey) return preset.envKey;
    return expectedEnvKeyForUrl(url);
  }

  async function handleContinue(): Promise<void> {
    if (provider.needsKey && !apiKey.trim()) {
      setError(t("setup.missingApiKey"));
      return;
    }
    if ((isLocal || isDashScope) && !baseUrl.trim()) {
      setError(t("setup.missingServerUrl"));
      return;
    }

    setSaving(true);
    setError("");

    try {
      if (provider.needsKey && provider.envKey) {
        await window.hermesAPI.setEnv(provider.envKey, apiKey.trim(), profile);
      } else if (isLocal && apiKey.trim()) {
        const envKey = resolveCustomEnvKey(baseUrl.trim());
        await window.hermesAPI.setEnv(envKey, apiKey.trim(), profile);
      }

      const configProvider = isLocal ? "custom" : provider.configProvider;
      const configBaseUrl =
        isLocal || isDashScope ? baseUrl.trim() : provider.baseUrl;
      const configModel = modelName.trim() || "";
      await window.hermesAPI.setModelConfig(
        configProvider,
        configModel,
        configBaseUrl,
        profile,
      );

      onComplete();
    } catch {
      setError(t("setup.saveFailed"));
      setSaving(false);
    }
  }

  return (
    <div className="screen setup-screen">
      {verifyWarning && onReinstall && onDismissVerifyWarning && (
        <VerifyWarningBanner
          onReinstall={onReinstall}
          onDismiss={onDismissVerifyWarning}
        />
      )}
      <div className="setup-panel">
        <h1 className="setup-title">{t("setup.title")}</h1>
        <p className="setup-subtitle">{t("setup.subtitle")}</p>

        <div className="setup-provider-grid">
          {PROVIDERS.setup.map((p) => {
            const active = selectedProvider === p.id;
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={active}
                className={`setup-provider-card ${active ? "selected" : ""}`}
                onClick={() => {
                  setSelectedProvider(p.id);
                  if (p.id === "alibaba") {
                    setBaseUrl(p.baseUrl);
                  }
                  setError("");
                }}
              >
                {active && (
                  <span className="setup-provider-check" aria-hidden="true">
                    <Check size={11} strokeWidth={3} />
                  </span>
                )}
                <span className="setup-provider-logo">
                  <BrandLogo provider={p.id} size={22} matchTheme={true} />
                </span>
                <span className="setup-provider-name">{t(p.name)}</span>
              </button>
            );
          })}
        </div>

        <div className="setup-form">
          {isLocal ? (
            <>
              <label className="setup-label">
                {t("setup.localGroupLabel")}
              </label>
              <div className="setup-local-presets">
                {LOCAL_PRESETS.filter((p) => p.group === "local").map(
                  (preset) => (
                    <button
                      key={preset.id}
                      className={`setup-local-preset ${baseUrl === preset.baseUrl ? "active" : ""}`}
                      onClick={() => applyLocalPreset(preset.baseUrl)}
                    >
                      <BrandLogo
                        provider={preset.id}
                        size={16}
                        matchTheme={true}
                      />
                      <span>{t(`setup.localPresets.${preset.id}`)}</span>
                    </button>
                  ),
                )}
              </div>

              <label className="setup-label" style={{ marginTop: 12 }}>
                {t("setup.remoteGroupLabel")}
              </label>
              <div className="setup-local-presets">
                {LOCAL_PRESETS.filter((p) => p.group === "remote").map(
                  (preset) => (
                    <button
                      key={preset.id}
                      className={`setup-local-preset ${baseUrl === preset.baseUrl ? "active" : ""}`}
                      onClick={() => applyLocalPreset(preset.baseUrl)}
                    >
                      <BrandLogo
                        provider={preset.id}
                        size={16}
                        matchTheme={true}
                      />
                      <span>{t(`setup.localPresets.${preset.id}`)}</span>
                    </button>
                  ),
                )}
              </div>

              <label className="setup-label" style={{ marginTop: 16 }}>
                {t("setup.serverUrl")}
              </label>
              <input
                className="input"
                type="text"
                placeholder={t("setup.modelBaseUrlPlaceholder")}
                value={baseUrl}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  setError("");
                }}
                autoFocus
              />
              <div className="setup-field-hint">
                {t("setup.customServerHint")}
              </div>

              <label className="setup-label" style={{ marginTop: 16 }}>
                {t("setup.customApiKeyLabel")}{" "}
                <span className="setup-label-optional">
                  {t("common.optional")}
                </span>
              </label>
              <div className="setup-input-group">
                <input
                  className="input"
                  type={showKey ? "text" : "password"}
                  placeholder="sk-..."
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setError("");
                  }}
                />
                <button
                  className="setup-toggle-visibility"
                  onClick={() => setShowKey(!showKey)}
                  type="button"
                >
                  {showKey ? t("common.hide") : t("common.show")}
                </button>
              </div>
              <div className="setup-field-hint">
                {t("setup.customApiKeyHint")}
              </div>

              <label className="setup-label" style={{ marginTop: 16 }}>
                {t("setup.modelName")}{" "}
                <span className="setup-label-optional">
                  {t("common.optional")}
                </span>
              </label>
              <input
                className="input"
                type="text"
                placeholder={t("setup.modelNamePlaceholder")}
                value={modelName}
                onChange={(e) => setModelName(e.target.value)}
              />
              <div className="setup-field-hint">
                {t("setup.defaultModelHint")}
              </div>
            </>
          ) : provider.needsKey ? (
            <>
              {isDashScope && (
                <>
                  <label className="setup-label">
                    {t("constants.dashscopeEndpoint")}
                  </label>
                  <select
                    className="input"
                    value={baseUrl}
                    onChange={(e) => {
                      setBaseUrl(e.target.value);
                      setError("");
                    }}
                  >
                    {DASHSCOPE_ENDPOINTS.map((endpoint) => (
                      <option key={endpoint.id} value={endpoint.baseUrl}>
                        {t(endpoint.name)}
                      </option>
                    ))}
                  </select>
                  <div className="setup-field-hint">
                    {t("setup.customServerHint")}
                  </div>
                </>
              )}

              <label
                className="setup-label"
                style={isDashScope ? { marginTop: 16 } : undefined}
              >
                {t("setup.apiKeyLabel", { provider: t(provider.name) })}
              </label>
              <div className="setup-input-group">
                <input
                  className="input"
                  type={showKey ? "text" : "password"}
                  placeholder={provider.placeholder}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setError("");
                  }}
                  onKeyDown={(e) => e.key === "Enter" && handleContinue()}
                  autoFocus
                />
                <button
                  className="setup-toggle-visibility"
                  onClick={() => setShowKey(!showKey)}
                  type="button"
                >
                  {showKey ? t("common.hide") : t("common.show")}
                </button>
              </div>

              <button
                className="setup-link"
                onClick={() => window.hermesAPI.openExternal(provider.url)}
              >
                {t("setup.noKeyHint")}
                <ExternalLink size={12} />
              </button>
            </>
          ) : (
            <>
              <div className="setup-field-hint">
                {t("setup.noApiKeyRequired", { provider: t(provider.name) })}
              </div>

              <label className="setup-label" style={{ marginTop: 16 }}>
                {t("setup.modelName")}{" "}
                <span className="setup-label-optional">
                  {t("common.optional")}
                </span>
              </label>
              <input
                className="input"
                type="text"
                placeholder={t("setup.modelNamePlaceholder")}
                value={modelName}
                onChange={(e) => setModelName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleContinue()}
                autoFocus
              />
              <div className="setup-field-hint">
                {t("setup.defaultModelHint")}
              </div>
            </>
          )}

          {error && <div className="setup-error">{error}</div>}

          <button
            className="btn btn-primary setup-continue"
            onClick={handleContinue}
            disabled={
              saving ||
              (provider.needsKey && !apiKey.trim()) ||
              ((isLocal || isDashScope) && !baseUrl.trim())
            }
            style={{ marginTop: isLocal ? 20 : 0 }}
          >
            {saving ? t("setup.saving") : t("setup.continue")}
            {!saving && <ArrowRight size={16} />}
          </button>
        </div>
      </div>
    </div>
  );
}

export default Setup;
