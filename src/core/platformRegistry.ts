import type { PlatformId, PlatformInfo } from '../types/pool';

/**
 * The platform registry: real authentication facts for all six platforms.
 * Adapters and UI must read platform data from here — never hard-code
 * console URLs, credential fields or scope lists elsewhere.
 */

const googleWorkspace: PlatformInfo = {
  id: 'google-workspace',
  displayName: 'Google Workspace',
  tagline: 'Google accounts, users, Gmail, Drive and Calendar via Google OAuth.',
  brandColor: '#4285F4',
  iconName: 'Chrome',
  authMethods: ['oauth2'],
  developerConsoleUrl: 'https://console.cloud.google.com/apis/credentials',
  developerConsoleLabel: 'Google Cloud Console — Credentials',
  docsUrl: 'https://developers.google.com/identity/protocols/oauth2',
  credentialFields: [
    {
      name: 'clientId',
      label: 'Client ID',
      secret: false,
      required: true,
      placeholder: 'xxxxxxxxxxxx-xxxx.apps.googleusercontent.com',
      helpText: 'OAuth 2.0 Client ID of type "Web application" from Google Cloud Console.',
    },
    {
      name: 'clientSecret',
      label: 'Client Secret',
      secret: true,
      required: true,
      placeholder: 'GOCSPX-…',
    },
    {
      name: 'redirectUri',
      label: 'Redirect URI',
      secret: false,
      required: true,
      placeholder: 'https://your-app.example.com/auth/google/callback',
      helpText: 'Must exactly match an Authorized redirect URI in the Cloud Console.',
    },
  ],
  scopes: [
    { id: 'openid', label: 'OpenID', recommended: true, access: 'read' },
    { id: 'email', label: 'Email address', recommended: true, access: 'read' },
    { id: 'profile', label: 'Basic profile', recommended: true, access: 'read' },
    {
      id: 'https://www.googleapis.com/auth/admin.directory.user.readonly',
      label: 'Directory users (read)',
      description: 'List/view Google Workspace users. Requires a Workspace admin.',
      access: 'read',
    },
    {
      id: 'https://www.googleapis.com/auth/admin.directory.group.readonly',
      label: 'Directory groups (read)',
      access: 'read',
    },
    {
      id: 'https://www.googleapis.com/auth/admin.directory.user',
      label: 'Directory users (manage)',
      description: 'Create/update Workspace users. Admin-only, sensitive.',
      access: 'read-write',
    },
    { id: 'https://www.googleapis.com/auth/gmail.readonly', label: 'Gmail (read)', access: 'read' },
    { id: 'https://www.googleapis.com/auth/gmail.send', label: 'Gmail (send)', access: 'write' },
    { id: 'https://www.googleapis.com/auth/drive.readonly', label: 'Drive (read)', access: 'read' },
    { id: 'https://www.googleapis.com/auth/drive', label: 'Drive (full)', access: 'read-write' },
    { id: 'https://www.googleapis.com/auth/calendar.readonly', label: 'Calendar (read)', access: 'read' },
    { id: 'https://www.googleapis.com/auth/calendar.events', label: 'Calendar events', access: 'read-write' },
  ],
  notes: [
    'Create an OAuth 2.0 Client ID (Web application) in Google Cloud Console and enable the APIs you plan to use (Admin SDK, Gmail, Drive, Calendar).',
    'Directory (admin.directory) scopes only work when the connecting user is a Google Workspace admin of the domain.',
    'For app-wide access to all mailboxes/files, Workspace admins can grant domain-wide delegation to a service account in the Admin Console — that flow uses a service account key, not this OAuth client.',
    'Scopes are configurable: request only the ones the pool actually needs — Google shows them all on the consent screen, and restricted scopes may require verification.',
  ],
  supportsUserAccounts: true,
  supportsBots: false,
};

const facebook: PlatformInfo = {
  id: 'facebook',
  displayName: 'Facebook',
  tagline: 'Facebook Pages and profiles via Meta OAuth and the Graph API.',
  brandColor: '#1877F2',
  iconName: 'Facebook',
  authMethods: ['oauth2'],
  developerConsoleUrl: 'https://developers.facebook.com/apps/',
  developerConsoleLabel: 'Meta for Developers — My Apps',
  docsUrl: 'https://developers.facebook.com/docs/graph-api',
  credentialFields: [
    {
      name: 'clientId',
      label: 'App ID',
      secret: false,
      required: true,
      placeholder: '123456789012345',
      helpText: 'The numeric App ID from your Meta app dashboard.',
    },
    { name: 'clientSecret', label: 'App Secret', secret: true, required: true },
    {
      name: 'redirectUri',
      label: 'Redirect URI',
      secret: false,
      required: true,
      placeholder: 'https://your-app.example.com/auth/facebook/callback',
      helpText: 'Must be listed under Facebook Login → Settings → Valid OAuth Redirect URIs.',
    },
  ],
  scopes: [
    { id: 'public_profile', label: 'Public profile', recommended: true, access: 'read' },
    { id: 'email', label: 'Email', recommended: true, access: 'read' },
    { id: 'pages_show_list', label: 'List Pages', description: 'List Pages the user manages.', recommended: true, access: 'read' },
    { id: 'pages_read_engagement', label: 'Read Page engagement', access: 'read' },
    { id: 'pages_manage_posts', label: 'Manage Page posts', access: 'write' },
    { id: 'pages_manage_metadata', label: 'Manage Page metadata', access: 'write' },
    { id: 'pages_read_user_content', label: 'Read Page user content', access: 'read' },
    { id: 'business_management', label: 'Business management', description: 'Manage business assets (ad accounts, Pages) via Business Manager.', access: 'read-write' },
    { id: 'ads_read', label: 'Ads (read)', access: 'read' },
    { id: 'ads_management', label: 'Ads (manage)', access: 'read-write' },
  ],
  notes: [
    'Create an app of type "Business" (or "Consumer") at Meta for Developers and add the Facebook Login product.',
    'Most Page permissions require Meta App Review before they work for users who are not admins/developers/testers of the app.',
    'User access tokens are short-lived (~1–2 hours) and can be exchanged for long-lived tokens (~60 days); Page tokens derived from a long-lived user token do not expire unless access is revoked.',
  ],
  supportsUserAccounts: true,
  supportsBots: false,
};

const instagram: PlatformInfo = {
  id: 'instagram',
  displayName: 'Instagram',
  tagline: 'Instagram professional accounts via Meta OAuth (Facebook Login or Instagram Login).',
  brandColor: '#E4405F',
  iconName: 'Instagram',
  authMethods: ['oauth2'],
  developerConsoleUrl: 'https://developers.facebook.com/apps/',
  developerConsoleLabel: 'Meta for Developers — My Apps',
  docsUrl: 'https://developers.facebook.com/docs/instagram-platform',
  credentialFields: [
    {
      name: 'clientId',
      label: 'App ID',
      secret: false,
      required: true,
      placeholder: '123456789012345',
      helpText: 'Meta App ID. With Instagram Login this is the Instagram App ID shown under Instagram → API setup.',
    },
    { name: 'clientSecret', label: 'App Secret', secret: true, required: true },
    {
      name: 'redirectUri',
      label: 'Redirect URI',
      secret: false,
      required: true,
      placeholder: 'https://your-app.example.com/auth/instagram/callback',
    },
  ],
  scopes: [
    { id: 'instagram_basic', label: 'Basic profile & media (Facebook Login)', description: 'Instagram API with Facebook Login: basic account info and media.', recommended: true, access: 'read' },
    { id: 'instagram_content_publish', label: 'Content publishing (Facebook Login)', access: 'write' },
    { id: 'instagram_manage_comments', label: 'Manage comments (Facebook Login)', access: 'read-write' },
    { id: 'instagram_manage_insights', label: 'Insights (Facebook Login)', access: 'read' },
    { id: 'pages_show_list', label: 'List Pages (Facebook Login)', description: 'Needed to find the Page linked to the Instagram professional account.', access: 'read' },
    { id: 'instagram_business_basic', label: 'Basic (Instagram Login)', description: 'Instagram API with Instagram Login: basic profile access without a Facebook Page.', recommended: true, access: 'read' },
    { id: 'instagram_business_content_publish', label: 'Content publishing (Instagram Login)', access: 'write' },
    { id: 'instagram_business_manage_comments', label: 'Manage comments (Instagram Login)', access: 'read-write' },
    { id: 'instagram_business_manage_insights', label: 'Insights (Instagram Login)', access: 'read' },
  ],
  notes: [
    'Only Instagram professional accounts (Business or Creator) can be linked — personal accounts are not supported by the API.',
    'Two flavors exist: Instagram API with Facebook Login (account must be linked to a Facebook Page; scopes instagram_basic, …) and Instagram API with Instagram Login (no Page needed; scopes instagram_business_*, …). Pick one per developer app.',
    'Publishing and insights permissions require Meta App Review for public use.',
  ],
  supportsUserAccounts: true,
  supportsBots: false,
};

const tiktok: PlatformInfo = {
  id: 'tiktok',
  displayName: 'TikTok',
  tagline: 'TikTok accounts via Login Kit OAuth 2.0 and the TikTok API for Business/Developers.',
  brandColor: '#000000',
  iconName: 'Music2',
  authMethods: ['oauth2'],
  developerConsoleUrl: 'https://developers.tiktok.com/apps',
  developerConsoleLabel: 'TikTok for Developers — Manage apps',
  docsUrl: 'https://developers.tiktok.com/doc/login-kit-overview',
  credentialFields: [
    {
      name: 'clientId',
      label: 'Client Key',
      secret: false,
      required: true,
      placeholder: 'aw…',
      helpText: 'TikTok calls the client id "Client Key".',
    },
    { name: 'clientSecret', label: 'Client Secret', secret: true, required: true },
    {
      name: 'redirectUri',
      label: 'Redirect URI',
      secret: false,
      required: true,
      placeholder: 'https://your-app.example.com/auth/tiktok/callback',
      helpText: 'Must exactly match the redirect URI registered in the TikTok app (Login Kit settings).',
    },
  ],
  scopes: [
    { id: 'user.info.basic', label: 'Basic user info', recommended: true, access: 'read' },
    { id: 'user.info.profile', label: 'Profile info', access: 'read' },
    { id: 'user.info.stats', label: 'Account statistics', access: 'read' },
    { id: 'video.list', label: 'List videos', access: 'read' },
    { id: 'video.upload', label: 'Upload videos (draft)', access: 'write' },
    { id: 'video.publish', label: 'Publish videos', access: 'write' },
  ],
  notes: [
    'Register the app at TikTok for Developers and add the Login Kit product; the redirect URI must be HTTPS and match exactly.',
    'Unaudited apps run in sandbox mode: uploads are private and only target users added in the developer portal can connect.',
    'Access tokens last 24 hours; refresh tokens last 365 days and rotate on use.',
  ],
  supportsUserAccounts: true,
  supportsBots: false,
};

const x: PlatformInfo = {
  id: 'x',
  displayName: 'X',
  tagline: 'X (Twitter) accounts via OAuth 2.0 with PKCE and the X API v2.',
  brandColor: '#000000',
  iconName: 'Twitter',
  authMethods: ['oauth2-pkce'],
  developerConsoleUrl: 'https://developer.x.com/en/portal/projects-and-apps',
  developerConsoleLabel: 'X Developer Portal — Projects & Apps',
  docsUrl: 'https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code',
  credentialFields: [
    {
      name: 'clientId',
      label: 'Client ID',
      secret: false,
      required: true,
      helpText: 'Found under your app’s "Keys and tokens" → OAuth 2.0 Client ID and Secret.',
    },
    {
      name: 'clientSecret',
      label: 'Client Secret',
      secret: true,
      required: false,
      helpText: 'Only for confidential clients. Public clients (SPA/mobile) use PKCE without a secret.',
    },
    {
      name: 'redirectUri',
      label: 'Callback URI',
      secret: false,
      required: true,
      placeholder: 'https://your-app.example.com/auth/x/callback',
      helpText: 'Must match a Callback URI in the app’s User authentication settings.',
    },
  ],
  scopes: [
    { id: 'tweet.read', label: 'Read posts', recommended: true, access: 'read' },
    { id: 'users.read', label: 'Read users', recommended: true, access: 'read' },
    { id: 'tweet.write', label: 'Write posts', access: 'write' },
    { id: 'tweet.moderate.write', label: 'Moderate posts', access: 'write' },
    { id: 'follows.read', label: 'Read follows', access: 'read' },
    { id: 'follows.write', label: 'Manage follows', access: 'write' },
    { id: 'like.read', label: 'Read likes', access: 'read' },
    { id: 'like.write', label: 'Manage likes', access: 'write' },
    { id: 'list.read', label: 'Read lists', access: 'read' },
    { id: 'list.write', label: 'Manage lists', access: 'write' },
    { id: 'dm.read', label: 'Read direct messages', access: 'read' },
    { id: 'dm.write', label: 'Send direct messages', access: 'write' },
    { id: 'media.write', label: 'Upload media', access: 'write' },
    {
      id: 'offline.access',
      label: 'Offline access (refresh tokens)',
      description: 'Without this scope the access token expires in 2 hours and cannot be refreshed.',
      recommended: true,
      access: 'read',
    },
  ],
  notes: [
    'OAuth 2.0 Authorization Code Flow with PKCE is the only supported flow for user accounts; enable it in the app’s User authentication settings and set the app type (Web App / SPA / Native).',
    'API access is tiered (Free / Basic / Pro) — most write and search endpoints require a paid tier.',
    'Request offline.access if the pool should keep accounts connected without re-login every 2 hours.',
  ],
  supportsUserAccounts: true,
  supportsBots: false,
};

const telegram: PlatformInfo = {
  id: 'telegram',
  displayName: 'Telegram',
  tagline: 'Telegram bots via Bot API tokens from @BotFather, plus manual account entries.',
  brandColor: '#26A5E4',
  iconName: 'Send',
  authMethods: ['bot-token', 'manual'],
  developerConsoleUrl: 'https://t.me/BotFather',
  developerConsoleLabel: '@BotFather (in Telegram)',
  docsUrl: 'https://core.telegram.org/bots/api',
  credentialFields: [
    {
      name: 'botToken',
      label: 'Bot Token',
      secret: true,
      required: true,
      placeholder: '123456789:AA…',
      helpText: 'Issued by @BotFather with /newbot. Anyone with this token controls the bot — it is stored only encrypted.',
    },
    {
      name: 'botUsername',
      label: 'Bot Username',
      secret: false,
      required: false,
      placeholder: '@my_pool_bot',
    },
  ],
  scopes: [],
  notes: [
    'There is no OAuth for Telegram user accounts: bots connect with a Bot API token from @BotFather; personal user accounts can only be tracked as manual entries in the pool (status "manual") — automating user accounts requires MTProto libraries and Telegram’s own login flow, which the pool does not perform.',
    'A bot cannot message a user first — the user must start the bot (or add it to a group) before it can send them messages.',
    'Bot tokens never expire but can be revoked/reissued anytime in @BotFather (/revoke). If a token leaks, revoke it immediately.',
    'Use the Bot API getMe call to validate a token and fetch the bot’s identity.',
  ],
  supportsUserAccounts: true,
  supportsBots: true,
};

export const PLATFORM_REGISTRY: Record<PlatformId, PlatformInfo> = {
  'google-workspace': googleWorkspace,
  facebook,
  instagram,
  tiktok,
  x,
  telegram,
};

/** All platforms, in display order. */
export const PLATFORM_LIST: PlatformInfo[] = [
  googleWorkspace,
  facebook,
  instagram,
  tiktok,
  x,
  telegram,
];

export const PLATFORM_IDS: PlatformId[] = PLATFORM_LIST.map((p) => p.id);

export function getPlatform(id: PlatformId): PlatformInfo {
  return PLATFORM_REGISTRY[id];
}

export function isPlatformId(value: string): value is PlatformId {
  return (PLATFORM_IDS as string[]).includes(value);
}
