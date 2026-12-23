import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./useI18n";
import type {
  LocalModelPullProgress,
  LocalModelStatus,
} from "../../../shared/local-models";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Manage the bundled local Ollama models: pull a tag into the profile store,
 *  see installed sizes, and delete weights through Ollama's own API. */
export default function LocalModelsSection({
  profile,
}: {
  profile?: string;
}): React.JSX.Element | null {
  const { t } = useI18n();
  const [status, setStatus] = useState<LocalModelStatus | null>(null);
  const [tag, setTag] = useState("");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<LocalModelPullProgress | null>(null);
  const [error, setError] = useState("");
  const [deletingTag, setDeletingTag] = useState<string | null>(null);
  const [confirmTag, setConfirmTag] = useState<string | null>(null);
  const runningRef = useRef(false);
  runningRef.current = running;

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await window.hermesAPI.getLocalModelStatus?.();
      if (!next) return;
      setStatus(next);
      setTag((prev) => prev || next.defaultTag);
    } catch {
      /* status is best-effort */
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const unsubscribeProgress = window.hermesAPI.onLocalModelPullProgress?.(
      (next) => {
        if (runningRef.current) setProgress(next);
      },
    );
    const unsubscribeLibrary = window.hermesAPI.onModelLibraryChanged?.(() => {
      void refresh();
    });
    return () => {
      unsubscribeProgress?.();
      unsubscribeLibrary?.();
    };
  }, [refresh]);

  async function startPull(): Promise<void> {
    const modelTag = tag.trim();
    if (!modelTag || running) return;
    setRunning(true);
    setError("");
    setProgress(null);
    try {
      const result = await window.hermesAPI.pullLocalModel(modelTag, profile);
      if (result.success) {
        await refresh();
      } else if (result.error === "cancelled") {
        setProgress(null);
      } else {
        setError(result.error || t("setup.localModel.failed"));
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("setup.localModel.failed"),
      );
    } finally {
      setRunning(false);
      setProgress(null);
    }
  }

  async function cancelPull(): Promise<void> {
    try {
      await window.hermesAPI.cancelLocalModelPull?.();
    } catch {
      /* the in-flight promise still settles */
    }
  }

  async function removeModel(modelTag: string): Promise<void> {
    setDeletingTag(modelTag);
    setError("");
    try {
      const result = await window.hermesAPI.deleteLocalModel(modelTag, profile);
      if (!result.success) {
        setError(result.error || t("setup.localModel.deleteFailed"));
        return;
      }
      setConfirmTag(null);
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("setup.localModel.deleteFailed"),
      );
    } finally {
      setDeletingTag(null);
    }
  }

  if (!status || (!status.bundled && status.models.length === 0)) {
    return null;
  }

  const models = status.models;

  return (
    <div className="settings-section local-models-section">
      <div className="settings-section-title">
        {t("setup.localModel.manageTitle")}
      </div>
      <div className="settings-field-hint settings-local-model-hint">
        {t("setup.localModel.manageHint")}
      </div>

      <div className="local-model-add-row">
        <input
          className="input"
          type="text"
          value={tag}
          onChange={(e) => {
            setTag(e.target.value);
            setError("");
          }}
          placeholder={t("setup.localModel.modelLabel")}
          disabled={running}
          aria-label={t("setup.localModel.modelLabel")}
        />
        {running ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void cancelPull()}
          >
            {t("setup.localModel.cancel")}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!tag.trim()}
            onClick={() => void startPull()}
          >
            {t("setup.localModel.download")}
          </button>
        )}
      </div>

      {running && (
        <div className="local-model-progress" role="status">
          <div className="local-model-progress-line">
            <span>{progress?.status || t("setup.localModel.downloading")}</span>
            {progress?.percent !== undefined && (
              <span>{progress.percent}%</span>
            )}
          </div>
          <div className="local-model-progress-track">
            <div
              className={
                progress?.percent !== undefined
                  ? "local-model-progress-fill"
                  : "local-model-progress-fill local-model-progress-fill--indeterminate"
              }
              style={
                progress?.percent !== undefined
                  ? { width: `${progress.percent}%` }
                  : undefined
              }
            />
          </div>
        </div>
      )}

      {error && (
        <div className="setup-error" role="alert">
          {error}
        </div>
      )}

      {models.length === 0 ? (
        <div className="settings-field-hint local-model-empty">
          {t("setup.localModel.empty")}
        </div>
      ) : (
        <div className="local-model-list">
          {models.map((m) => (
            <div key={m.name} className="local-model-row">
              <div className="local-model-row-info">
                <span className="local-model-row-name">{m.name}</span>
                <span className="local-model-row-size">
                  {formatBytes(m.size)}
                </span>
              </div>
              {confirmTag === m.name ? (
                <div className="local-model-row-confirm">
                  <span>{t("setup.localModel.deleteConfirm")}</span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={deletingTag === m.name}
                    onClick={() => void removeModel(m.name)}
                  >
                    {t("setup.localModel.delete")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={deletingTag === m.name}
                    onClick={() => setConfirmTag(null)}
                  >
                    {t("setup.localModel.cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setError("");
                    setConfirmTag(m.name);
                  }}
                >
                  {t("setup.localModel.delete")}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
