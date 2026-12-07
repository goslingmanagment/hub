export function decodeMozLz4(input: Buffer, maxOutputBytes?: number): Buffer | null;
export function sessionTabUrls(session: unknown): string[] | null;
export function isOnlyMonsterPanelUrl(rawUrl: string): boolean;
export function isStuckOnOnlyMonsterPanel(input: { tabUrls: readonly string[] | null; title: string | null }): boolean;
