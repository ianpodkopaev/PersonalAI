/** Renderer-supplied VPN credentials (AnyConnect + Google Authenticator 2FA). */
export interface VpnCredentials {
  username: string;
  googleCode: string;
  password: string;
}

/** Live VPN state pushed to the renderer ("vpn-state-changed"). */
export interface VpnStatus {
  connected: boolean;
  /** Last failure reason (spawn error / non-zero exit tail), null when healthy. */
  error: string | null;
}

export const VPN_STATE_CHANNEL = "vpn-state-changed";
