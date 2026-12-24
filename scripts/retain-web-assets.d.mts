export const RETAIN_SECONDS: number;
export function retainWebAssets(
  running: string,
  candidate: string,
  now: number,
): { files: number; bytes: number; expired: number };
