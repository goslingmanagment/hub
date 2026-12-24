import { failAvatar, storeRawAvatar } from "@agency_hub_core/db";

import type { ResourceModule } from "../../engine/resource.ts";
import { createMediaDownloadModule, type MediaDownloadSink } from "./media-download.ts";
import { isMediaLookImageAnswer, MEDIA_LOOK_POLICY } from "./media-look.ts";

// `avatar.fetch`: the picture of a fan or of the page itself, one image request of the page with the describer's
// transport and hops (./media-download.ts), its own key and breaker. The applies that read a profile ask for it
// (../lib/fan-avatars.ts), the signed URL sealed in the work's secret. The subject is the avatar's row and the picture it
// showed then, `avatar:<row id>:<Fansly's avatar id>`: another picture is another work, and an answer that comes after the
// profile has changed is not taken for the new one's.
//
// A 2xx's bytes go onto the row as they are (`avatars.raw`, 0551) and nothing else happens in the apply: the worker
// encodes them (services/avatars/worker.ts). A failure closes the work; the next profile read asks anew.
//
// Nothing here writes, logs or returns the URL.

export const AVATAR_FETCH_KEY = "avatar.fetch";

export interface AvatarSubject { avatarId: number; sourceRef: string }

export function avatarSubject({ avatarId, sourceRef }: AvatarSubject): string {
  return `avatar:${avatarId}:${sourceRef}`;
}

export function parseAvatarSubject(subject: string): AvatarSubject | null {
  const [, id, sourceRef] = /^avatar:([1-9][0-9]{0,15}):([0-9]{1,32})$/.exec(subject) ?? [];
  const avatarId = Number(id);
  return sourceRef === undefined || !Number.isSafeInteger(avatarId) ? null : { avatarId, sourceRef };
}

export const AVATAR_SINK: MediaDownloadSink = {
  subjectId: (subject) => parseAvatarSubject(subject)?.avatarId ?? null,
  async store(tx, input) {
    const { avatarId: id, sourceRef } = parseAvatarSubject(input.subject)!;
    if (input.bytes.length === 0 || !isMediaLookImageAnswer(input.contentType, input.bytes)) {
      await failAvatar(tx, { id, sourceRef });
      return { ok: false, failure: "not_an_image" };
    }
    const stored = await storeRawAvatar(tx, { id, sourceRef, bytes: input.bytes });
    if (stored === "gone") return { ok: false, failure: "avatar_gone" };
    return { ok: true, result: { avatarId: id, known: stored === "known", bytes: input.bytes.length, hops: input.hops } };
  },
};

export const avatarModule: ResourceModule = createMediaDownloadModule(MEDIA_LOOK_POLICY, AVATAR_SINK);
