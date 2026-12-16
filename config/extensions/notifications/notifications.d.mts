export interface DesktopNotificationConfig {
  enabled: boolean;
  timeoutMs: number;
}

export interface NtfyNotificationConfig {
  enabled: boolean;
  serverUrl: string;
  topic: string;
  tokenFile: string;
  timeoutMs: number;
}

export interface NotificationConfig {
  desktop: DesktopNotificationConfig;
  ntfy: NtfyNotificationConfig;
}

export interface NotificationPayload {
  title: string;
  body: string;
}

export interface DeliveryResult {
  channel: "desktop" | "ntfy";
  sent: boolean;
  skipped?: boolean;
  error?: string;
}

export function normalizeConfig(value: unknown): NotificationConfig;
export function createNotifications(
  ctx: { cwd: string; sessionManager: { getSessionId(): string } },
  sessionName: string | undefined,
  status: string,
  phoneText?: string,
): { desktop: NotificationPayload; phone: NotificationPayload };
export function sendDesktop(
  config: DesktopNotificationConfig,
  notification: NotificationPayload,
  exec: (command: string, args: string[], options: { timeout: number }) => Promise<{ code: number; stderr: string }>,
): Promise<DeliveryResult>;
export function sendNtfy(
  config: NtfyNotificationConfig,
  notification: NotificationPayload,
  dependencies?: {
    readFile?: (path: string, encoding: string) => Promise<string>;
    fetch?: typeof fetch;
  },
): Promise<DeliveryResult>;
