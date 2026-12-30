/** Opt-in ways for a standalone dashboard to remember devices without direct HTTPS or loopback. */
export interface OcxDashboardAccessConfig {
  /** The one reverse proxy a dashboard may sit behind and still remember devices (#8338). */
  dashboardTrustedProxy?: {
    origin: string;
    proxyAddresses: string[];
    trustHeaders?: Array<"x-forwarded-host" | "x-forwarded-proto">;
  };
  /**
   * Non-loopback bind only: exact `http://<private IPv4>[:port]` origins at which devices may be
   * remembered without TLS. Parsed by src/config/dashboard-remember-http.ts; enforced in
   * src/server/persistent-gui-session.ts.
   */
  dashboardRememberHttpOrigins?: string[];
}
