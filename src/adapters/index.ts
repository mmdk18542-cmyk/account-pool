/**
 * adapters/index.ts — Unit 2 registry: PlatformId -> PlatformAdapter.
 * Unit 3/4 import { platformAdapters, getAdapter } from here.
 */

import type { PlatformAdapter, PlatformId } from './types';
import { googleWorkspaceAdapter } from './googleWorkspace';
import { facebookAdapter } from './facebook';
import { instagramAdapter } from './instagram';
import { tiktokAdapter } from './tiktok';
import { xAdapter } from './x';
import { telegramAdapter } from './telegram';

export const platformAdapters: Record<PlatformId, PlatformAdapter> = {
  'google-workspace': googleWorkspaceAdapter,
  facebook: facebookAdapter,
  instagram: instagramAdapter,
  tiktok: tiktokAdapter,
  x: xAdapter,
  telegram: telegramAdapter,
};

export function getAdapter(platformId: PlatformId): PlatformAdapter {
  return platformAdapters[platformId];
}

export const ALL_PLATFORM_IDS = Object.keys(platformAdapters) as PlatformId[];

export * from './types';
export { googleWorkspaceAdapter, buildGoogleAuthUrl, GOOGLE_WORKSPACE_SCOPES } from './googleWorkspace';
export { facebookAdapter, FACEBOOK_SCOPES } from './facebook';
export { instagramAdapter, INSTAGRAM_SCOPES } from './instagram';
export { tiktokAdapter, TIKTOK_SCOPES } from './tiktok';
export { xAdapter, buildXAuthUrl, X_SCOPES } from './x';
export {
  telegramAdapter,
  validateBotToken,
  makeManualTelegramAccount,
} from './telegram';
