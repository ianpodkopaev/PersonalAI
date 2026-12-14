import type { InstallProgress } from "../../../../shared/update-progress";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, Copy } from "../../assets/icons";
import OnboardHero from "../../components/common/OnboardHero";

import { useI18n } from "../../components/useI18n";

interface InstallProps {
  onComplete: () => void;
  onCancel: () => void;
}

function Install({ onComplete, onCancel }: InstallProps): React.JSX.Element {
  const { t } = useI18n();
  const [progress, setProgress] = useState<InstallProgress>({
    step: 0,
    totalSteps: 7,
    title: t("install.preparing"),
    detail: t("install.startingInstall"),
    log: "",
  });
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const translateRef = useRef(t);

  useEffect(() => {
    translateRef.current = t;
  }, [t]);

  // The install runs immediately on mount — the confirmation step is gone.
  useEffect(() => {
    let isMounted = true;
    const cleanup = window.hermesAPI.onInstallProgress((p) => {
      if (isMounted) setProgress(p);
    });

    window.hermesAPI
      .startInstall()
      .then((result) => {
        if (!isMounted) return;
        if (result.success) {
          setDone(true);
        } else {
          setFailed(
            result.error ||
              translateRef.current("install.installationFailedHint"),
          );
        }
      })
      .catch((err) => {
        if (!isMounted) return;
        setFailed(
          err.message || translateRef.current("install.installationFailedHint"),
        );
      });

    return () => {
      isMounted = false;
      cleanup();
    };
  }, []);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [progress.log]);

  function handleCopyLogs(): void {
    const text = `Installation Error:\n${failed}\n\n--- Full Log ---\n${progress.log}`;
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const eyebrow = done ? "COMPLETE" : failed ? "ERROR" : "INSTALLING";
  const title = done
    ? t("install.installationComplete")
    : failed
      ? t("install.installationFailed")
      : t("install.installingHermes");

  return (
    <OnboardHero eyebrow={eyebrow} title={title} wide>
      <div className="onboard-progress">
        <div className="onboard-progress-head">
          <span className="onboard-progress-step">
            {done || failed ? (
              title
            ) : (
              <>
                {progress.totalSteps > 0 && (
                  <>
                    <b>
                      Step {progress.step} of {progress.totalSteps}
                    </b>{" "}
                    ·{" "}
                  </>
                )}
                {progress.title}
              </>
            )}
          </span>
          <span className="onboard-progress-percent">
            {done ? "100%" : null}
          </span>
        </div>
        <div
          className="onboard-progress-track"
          role="progressbar"
          aria-label={progress.title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={done ? 100 : undefined}
          aria-valuetext={failed || (done ? t("common.done") : progress.title)}
        >
          <div
            className={`onboard-progress-fill${failed ? " onboard-progress-fill--error" : !done ? " onboard-progress-fill--indeterminate" : ""}`}
            style={{ width: done ? "100%" : failed ? "0%" : undefined }}
          />
        </div>
        {!done && !failed && (
          <p className="onboard-progress-detail">{progress.detail}</p>
        )}
      </div>

      <div className="onboard-terminal">
        <div className="onboard-terminal-bar">
          <div className="onboard-terminal-dots">
            <span />
            <span />
            <span />
          </div>
          <span className="onboard-terminal-title">hermes-installer</span>
        </div>
        <div className="onboard-terminal-body" ref={logRef} data-selectable>
          {progress.log || t("install.waitingToStart")}
        </div>
      </div>

      {failed && (
        <div className="onboard-actions">
          <button
            className="onboard-btn onboard-btn-glass"
            onClick={handleCopyLogs}
          >
            <Copy size={15} />
            {copied ? t("install.copied") : t("install.copyLogs")}
          </button>
        </div>
      )}

      {done && (
        <div className="onboard-actions">
          <button
            className="onboard-btn onboard-btn-primary"
            onClick={onComplete}
          >
            {t("install.continueToSetup")}
            <ArrowRight size={16} />
          </button>
        </div>
      )}

      {!done && !failed && (
        <button className="onboard-btn onboard-btn-text" onClick={onCancel}>
          {t("install.cancelInstallation")}
        </button>
      )}
    </OnboardHero>
  );
}

export default Install;
