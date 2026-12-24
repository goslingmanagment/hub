/** A page of ours as every screen names it. The key is its id. */
export interface WbPageDoc {
  label: string;
  platform: string;
  username: string | null;
  displayName: string | null;
  /** Its model; pages stand in the order of `order`, `slug`, `label`. */
  model: { id: number; slug: string; name: string; order: number };
  /** The key of its avatar (`/api/v1/avatars/<key>`), when Hub has one. */
  avatar?: string;
}
