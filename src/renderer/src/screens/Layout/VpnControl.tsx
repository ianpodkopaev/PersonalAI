import { memo, useEffect, useState } from "react";
import { Shield } from "../../assets/icons";
import { useI18n } from "../../components/useI18n";
import type { VpnStatus } from "../../../../shared/vpn";

const USERNAME_KEY = "hermes:vpn-username";

/**
 * VPN status button pinned to the right end of the title-bar/tabs strip
 * (grey = disconnected, green = connected). When disconnected, clicking it
 * opens a credentials popup (username cached in localStorage, Google
 * Authenticator code, password); when connected, clicking disconnects.
 * All hermesAPI access is optional-chained: Layout tests render with a
 * partial mock.
 */
export const VpnControl = memo(function VpnControl(): React.JSX.Element {
  const { t } = useI18n();
  const [connected, setConnected] = useState(false);
  const [popupOpen, setPopupOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [googleCode, setGoogleCode] = useState("");
  const [password, setPassword] = useState("");

  // Mirror main-process state: initial fetch + live updates (spawn/exit/failure).
  useEffect(() => {
    const api = window.hermesAPI;
    if (!api?.vpnStatus || !api?.onVpnStateChanged) return;
    let cancelled = false;
    api
      .vpnStatus()
      .then((status: VpnStatus) => {
        if (!cancelled) setConnected(status.connected);
      })
      .catch(() => {});
    const unsub = api.onVpnStateChanged((status) => {
      if (cancelled) return;
      setConnected(status.connected);
      // Async failure (openconnect spawned then died: bad creds, sudo
      // cancelled, …) — surface the reason instead of silently greying out.
      if (!status.connected && status.error) {
        setError(status.error);
        setPopupOpen(true);
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const handleButtonClick = (): void => {
    if (connected) {
      void window.hermesAPI?.vpnDisconnect?.().catch(() => {});
      return;
    }
    setError(null);
    setUsername((prev) => prev || localStorage.getItem(USERNAME_KEY) || "");
    setPopupOpen(true);
  };

  const handleConnect = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const status = await window.hermesAPI?.vpnConnect?.({
        username,
        googleCode,
        password,
      });
      if (status && !status.error) {
        localStorage.setItem(USERNAME_KEY, username.trim());
        setPopupOpen(false);
        setPassword("");
        setGoogleCode("");
      } else {
        setError(status?.error ?? t("vpn.connectFailed"));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className={`vpn-control ${connected ? "connected" : ""}`}
        title={connected ? t("vpn.disconnect") : t("vpn.connect")}
        aria-label={connected ? t("vpn.disconnect") : t("vpn.connect")}
        aria-pressed={connected}
        onClick={handleButtonClick}
      >
        <Shield size={14} />
        <span className="vpn-control-label">VPN</span>
      </button>
      {popupOpen && (
        <div
          className="vpn-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) setPopupOpen(false);
          }}
        >
          <div
            className="vpn-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="vpn-modal-title"
          >
            <div className="vpn-modal-title" id="vpn-modal-title">
              {t("vpn.title")}
            </div>
            <div className="settings-field">
              <label className="settings-field-label" htmlFor="vpn-username">
                {t("vpn.username")}
              </label>
              <input
                id="vpn-username"
                className="input"
                type="text"
                value={username}
                autoComplete="off"
                autoFocus
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <div className="settings-field">
              <label className="settings-field-label" htmlFor="vpn-google-code">
                {t("vpn.googleCode")}
              </label>
              <input
                id="vpn-google-code"
                className="input"
                type="text"
                inputMode="numeric"
                value={googleCode}
                autoComplete="off"
                onChange={(e) => setGoogleCode(e.target.value)}
              />
            </div>
            <div className="settings-field">
              <label className="settings-field-label" htmlFor="vpn-password">
                {t("vpn.password")}
              </label>
              <input
                id="vpn-password"
                className="input"
                type="password"
                value={password}
                autoComplete="off"
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            {error && <div className="vpn-modal-error">{error}</div>}
            <div className="vpn-modal-actions">
              <button
                type="button"
                onClick={() => setPopupOpen(false)}
                disabled={busy}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="primary"
                onClick={handleConnect}
                disabled={busy}
              >
                {busy ? t("vpn.connecting") : t("vpn.connectButton")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
});
