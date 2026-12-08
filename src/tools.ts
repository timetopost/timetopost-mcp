/**
 * Registers all TimeToPost tools on an McpServer. Each tool is a thin wrapper
 * over a backend REST endpoint, using the caller's bearer token (so the backend
 * enforces auth + org-scoping). `apiFor` returns the API client for the current
 * request, for stdio it's a fixed token; for the remote/OAuth server it's
 * derived per-request from the validated access token.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { TimeToPostApi, ApiResult } from './api.js';

const TZ_MESSAGE =
  'scheduledAt needs a timezone. End it with Z for UTC or an offset like +02:00, for example 2026-10-12T09:00:00Z.';

type ApiFor = (extra: unknown) => TimeToPostApi;

/** Shared by the account details write tools. */
const ACCOUNT_META_WRITE_RULES =
  'Values must come from list_account_meta_fields (field keys, allowed values and formats); unknown fields are rejected. Passwords, tokens, cookies, proxy logins, IP addresses, phone numbers and email addresses are rejected in every field, custom keys and notes.';

const FIRST_COMMENT_DESCRIPTION =
  'First comment posted under the post immediately after it publishes, written by the human (never add hashtags or text they did not write). ' +
  'Supported on X (as your reply), Bluesky, Mastodon, Pixelfed, Telegram and Slack; Instagram, Threads and Facebook only once the account has the comment permission; ignored on other networks. ' +
  'A string, or {text, networks:{twitter, bluesky, ...}} for per-network text ("" skips a network). A failed comment never fails the post; get_post shows platformData.firstCommentResults.';
const DM_FUNNEL_DESCRIPTION =
  'Instagram comment-to-DM funnel created WITH this post (needs an Instagram target and comment management on the workspace). ' +
  'When someone comments a keyword they get dmTemplate as a private reply (and publicReplyTemplate under their comment, if set). ' +
  'ON by default and live the moment the post publishes, replying within seconds; active:false saves it paused. Switching it on needs a ' +
  'publish-capable token (a draft-only token saves it paused). The response carries dmFunnel.status (live | waiting_for_publish | paused) and dmFunnelError.';
const dmLinkTagsInput = z
  .object({
    slug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/).optional().describe('Readable short-link slug, e.g. clef-melowen-postabc. Default <product>-<handle>-<post>'),
    channel: z.string().max(32).optional().describe('Platform label, default instagram'),
    campaign: z.string().max(60).optional().describe('Product / campaign label'),
    accountHandle: z.string().max(80).optional().describe('Account handle the post runs on (lead_ref)'),
    postLabel: z.string().max(80).optional().describe('Post id or label (post_ref)'),
    note: z.string().max(200).optional(),
  })
  .strict()
  .optional()
  .describe('Farm tags for the tracked go short link (https://go.<product>/<slug>)');
const LABELS_DESCRIPTION =
  'Optional labels on the post, such as format or episode. Keys: a-z, 0-9 and _, 2 to 40 characters, starting with a letter; 30 keys max. Values: text (200 characters max), a number or true/false. No secrets. Group results with get_analytics_by_meta group_by=label.<key>.';
const labelsInput = z.record(z.union([z.string().max(200), z.number(), z.boolean()]));

const dmFunnelInput = z
  .object({
    keywords: z.array(z.string().min(1).max(64)).min(1).max(20).describe('Comment keywords, e.g. ["CHECKLIST"]; case, width and apostrophes are ignored'),
    dmTemplate: z.string().min(1).max(1000).describe('DM text written by the human; {{link}} marks where the link goes, otherwise it is appended'),
    leadUrl: z.string().url().describe('HTTPS link sent in the DM. With trackClicks false, this exact URL is sent'),
    publicReplyTemplate: z.string().max(500).nullable().optional().describe('Optional public reply under the comment, e.g. "Sent you a DM!"'),
    integrationId: z.string().min(1).optional().describe('Instagram integration id; only needed when the post goes to several Instagram accounts'),
    name: z.string().max(100).optional(),
    dailyCap: z.number().int().min(1).max(50).optional(),
    promoCode: z.string().optional().describe('Optional active Stripe promotion code appended as ?promo='),
    utmCampaign: z.string().max(60).optional(),
    trackClicks: z.boolean().optional().describe('Track link clicks (default true). False sends leadUrl exactly as given: no redirect, no shortener, no added parameters'),
    linkTags: dmLinkTagsInput,
    active: z.boolean().optional().describe('false = save paused; default true'),
  })
  .strict();
const firstCommentInput = z.union([
  z.string().max(8000),
  z.object({ text: z.string().max(8000).optional(), networks: z.record(z.string().max(8000)).optional() }).strict(),
]);

/**
 * Server-level guidance sent to MCP clients at initialize, and appended to the
 * content-writing tools. Founder rule (2026-07-02): AI-drafted posts must not
 * read like AI wrote them, for this account or any customer's.
 */
export const WRITING_STYLE_GUIDELINE =
  "Writing style for any post content you draft: write like the account's human owner, not like an AI. " +
  'NEVER use em dashes, en dashes or double hyphens; use a period, comma or colon instead. ' +
  'Skip hashtag spam (0-1 hashtags), filler openers ("Exciting news!") and rocket/sparkle emoji. ' +
  "Before drafting, read the account's recent posts with list_posts and match their voice, casing and rhythm.";

function toContent(result: ApiResult) {
  const text = JSON.stringify(result.data, null, 2);
  return {
    content: [{ type: 'text' as const, text }],
    isError: !result.ok,
  };
}

async function requestWithMcpHeader(
  api: TimeToPostApi,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown
): Promise<ApiResult> {
  return api.requestWithMcpHeader(method, path, body);
}

// Providers connect_account_link hands out a deep link for. Mirrors the hosted
// surface (backend/src/mcp/server.ts) so the two stay in parity.
const CONNECT_PROVIDERS = [
  'listmonk',
  'farcaster',
  'dribbble',
  'mastodon',
  'pixelfed',
  'discord',
  'lemmy',
  'twitch',
  'slack',
  'kick',
  'instagram',
  'twitter',
  'tiktok',
  'facebook',
  'pinterest',
  'youtube',
  'gmb',
  'linkedin', 'linkedin_page',
  'reddit',
  'threads',
  'hashnode',
] as const;

const connectAppBaseUrl = () =>
  (process.env.APP_URL || process.env.FRONTEND_URL || process.env.PUBLIC_URL || 'https://timetopost.co').replace(
    /\/$/,
    ''
  );


/**
 * Which capability each tool needs (backend core/api-tokens.ts). Enforced
 * server-side in middleware on the REST routes these tools proxy, a
 * draft-scoped token calling a `publish` tool gets a 403 no matter what a tool
 * description claims.
 *
 * Kept in lockstep with the hosted surface's TOOL_CAPABILITIES
 * (backend/src/mcp/server.ts); mcp-parity.test.ts fails the build if they diverge.
 */
export const TOOL_CAPABILITIES: Record<string, 'read' | 'draft' | 'publish'> = {
  whoami: 'read',
  get_capabilities: 'read',
  prompt_suggest: 'read',
  prompt_library_list: 'read',
  list_integrations: 'read',
  get_tiktok_creator_info: 'read',
  add_to_collection: 'draft',
  connect_account_link: 'read',
  list_lemmy_communities: 'read',
  list_slack_channels: 'read',
  list_boards: 'read',
  list_posts: 'read',
  get_post: 'read',
  list_accounts: 'read',
  list_account_meta_fields: 'read',
  get_account_meta: 'read',
  set_account_meta: 'draft',
  bulk_set_account_meta: 'draft',
  get_account_meta_history: 'read',
  get_analytics_by_meta: 'read',
  list_account_meta_presets: 'read',
  get_account_stats: 'read',
  lookup_source_code: 'read',
  export_source_codes: 'read',
  get_conversions_summary: 'read',
  list_conversions: 'read',
  save_account_meta_preset: 'draft',
  import_accounts: 'draft',
  push_conversions: 'draft',
  set_custom_field_def: 'draft',
  delete_custom_field_def: 'draft',
  set_bio_link: 'draft',
  upload_media: 'draft',
  prepare_media_upload: 'draft',
  finalize_media_upload: 'draft',
  schedule_post: 'draft',
  check_post: 'read',
  create_trial_batch: 'draft',
  publish_post: 'publish',
  update_post: 'publish',
  cancel_post: 'draft',
  get_engagement_summary: 'read',
  get_optimal_times: 'read',
  scheduler_status: 'read',
  create_digest_drafts: 'draft',
  create_drafts: 'draft',
  import_posts_csv: 'draft',
  read_article_draft: 'read',
  edit_article_draft: 'draft',
  review_article_draft: 'draft',
  list_articles: 'read',
  get_article: 'read',
  update_article: 'publish',
  list_drafts: 'read',
  approve_draft: 'publish',
  reject_draft: 'draft',
  list_approvals: 'read',
  shorts_generate: 'draft',
  generate_short_video: 'draft',
  shorts_status: 'read',
  publish_thread: 'publish',
  list_brands: 'read',
  get_engagement_by_tag: 'read',
  get_post_metrics: 'read',
  build_in_public_connect_link: 'read',
  build_in_public_status: 'read',
  autoseo_connect_site: 'draft',
  autoseo_integration_kit: 'read',
  autoseo_verify_site: 'draft',
  autoseo_list_sites: 'read',
  autoseo_configure: 'draft',
  autoseo_set_approval_mode: 'publish',
  build_in_public_configure: 'publish',
  resolve_approval: 'publish',
  dm_funnel_activate: 'publish',
  autoseo_auto_configure: 'draft',
  autoseo_propose_topics: 'draft',
  autoseo_mine_questions: 'draft',
  autoseo_rising_phrases: 'draft',
  autoseo_generate_post: 'draft',
  autoseo_import_article: 'publish',
  autoseo_import_batch: 'publish',
  keyword_research: 'draft',
  keyword_add_to_plan: 'draft',
  create_posts_from_source: 'draft',
  get_source_status: 'read',
  list_sources: 'read',
  create_dm_funnel: 'draft',
  list_dm_funnels: 'read',
  list_funnel_hits: 'read',
  reach_summary: 'read',
  reach_list_posts: 'read',
  reach_get_post: 'read',
  reach_hints: 'read',
  list_creators: 'read',
  add_creator: 'draft',
  remove_creator: 'draft',
  list_inspiration: 'read',
  add_inspiration: 'draft',
  update_inspiration: 'draft',
  list_hooks: 'read',
  add_hook: 'draft',
  remove_hook: 'draft',
  remove_inspiration: 'draft',
  get_ai_usage: 'read',
  create_video_spinoff: 'draft',
  create_slideshow_test_from_inspiration: 'draft',
  list_reaction_clips: 'read',
  get_reaction_clip: 'read',
  add_reaction_clip: 'draft',
  create_reaction_video: 'draft',
  get_reaction_video: 'read',
  research_app: 'draft',
  analyze_app_strategy: 'read',
  copy_app_strategy: 'draft',
  get_test_settings: 'read',
  set_test_settings: 'draft',
  create_test_from_url: 'draft',
  list_clone_products: 'read',
  clone_from_url: 'draft',
  list_tests: 'read',
  test_results: 'read',
  promote_winner: 'draft',
};

/**
 * MCP tool annotations: client-facing hints per the MCP spec's ToolAnnotations
 * shape (readOnlyHint, destructiveHint, idempotentHint, openWorldHint) plus a
 * short human-readable title per tool. These are hints only, never a
 * substitute for the capability enforcement above, but they are what a
 * connectors directory scanner and a cautious agent both check before ever
 * calling a tool.
 *
 * Kept in lockstep with the hosted surface's TOOL_ANNOTATIONS
 * (backend/src/mcp/server.ts): values must match exactly, or the two MCP
 * surfaces hand an agent conflicting safety signals for the same tool name.
 * Typed against TOOL_CAPABILITIES's own key set so a tool added to one map
 * without a matching entry in the other fails the build, not just a test.
 */
export const TOOL_ANNOTATIONS: Record<keyof typeof TOOL_CAPABILITIES, ToolAnnotations> = {
  whoami: { title: 'Whoami', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_capabilities: { title: 'Get Capabilities', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  prompt_suggest: { title: 'Suggest Prompt', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  prompt_library_list: { title: 'List Prompt Library', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_integrations: { title: 'List Integrations', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_tiktok_creator_info: { title: 'Get TikTok Creator Info', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  add_to_collection: { title: 'Add To Collection', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  connect_account_link: { title: 'Connect Account Link', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  list_lemmy_communities: { title: 'List Lemmy Communities', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  list_slack_channels: { title: 'List Slack Channels', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  list_boards: { title: 'List Boards', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_posts: { title: 'List Posts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_post: { title: 'Get Post', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_accounts: { title: 'List Accounts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_account_meta_fields: { title: 'List Account Detail Fields', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_account_meta: { title: 'Get Account Details', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  set_account_meta: { title: 'Set Account Details', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  bulk_set_account_meta: { title: 'Bulk Set Account Details', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_account_meta_history: { title: 'Account Details History', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_analytics_by_meta: { title: 'Analytics By Account Details', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_account_meta_presets: { title: 'List Account Detail Presets', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_account_stats: { title: 'Get Account Stats', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  lookup_source_code: { title: 'Look Up Source Code', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  export_source_codes: { title: 'Export Source Codes', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_conversions_summary: { title: 'Conversions Summary', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_conversions: { title: 'List Conversions', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  save_account_meta_preset: { title: 'Save Account Detail Preset', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  import_accounts: { title: 'Import Accounts', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  push_conversions: { title: 'Push Conversions', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  set_custom_field_def: { title: 'Set Custom Field Definition', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  delete_custom_field_def: { title: 'Delete Custom Field Definition', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  set_bio_link: { title: 'Set Bio Link', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  upload_media: { title: 'Upload Media', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  prepare_media_upload: { title: 'Prepare Media Upload', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  finalize_media_upload: { title: 'Finalize Media Upload', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  schedule_post: { title: 'Schedule Post', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  check_post: { title: 'Check Post', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  create_trial_batch: { title: 'Create Trial Reel Batch', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  publish_post: { title: 'Publish Post', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  update_post: { title: 'Update / Reschedule Post', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  cancel_post: { title: 'Cancel Post', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  get_engagement_summary: { title: 'Get Engagement Summary', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  get_optimal_times: { title: 'Get Optimal Times', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  scheduler_status: { title: 'Scheduler Status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  create_digest_drafts: { title: 'Create Digest Drafts', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  create_drafts: { title: 'Create Drafts', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  import_posts_csv: { title: 'Import Posts CSV', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read_article_draft: { title: 'Read Article Draft', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  edit_article_draft: { title: 'Edit Article Draft', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  review_article_draft: { title: 'Review Article Draft', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  list_articles: { title: 'List Articles', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_article: { title: 'Get Article', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  update_article: { title: 'Update Live Article', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  list_drafts: { title: 'List Drafts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approve_draft: { title: 'Approve Draft', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  reject_draft: { title: 'Reject Draft', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  list_approvals: { title: 'List Approvals', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  shorts_generate: { title: 'Generate Short', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  generate_short_video: { title: 'Generate Short Video', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  shorts_status: { title: 'Shorts Status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  publish_thread: { title: 'Publish Thread', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  list_brands: { title: 'List Brands', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_engagement_by_tag: { title: 'Get Engagement By Tag', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  get_post_metrics: { title: 'Get Post Metrics', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  build_in_public_connect_link: { title: 'Build In Public Connect Link', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  build_in_public_status: { title: 'Build In Public Status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  autoseo_connect_site: { title: 'AutoSEO Connect Site', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  autoseo_integration_kit: { title: 'AutoSEO Integration Kit', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  autoseo_verify_site: { title: 'AutoSEO Verify Site', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  autoseo_list_sites: { title: 'AutoSEO List Sites', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  autoseo_configure: { title: 'AutoSEO Configure', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  autoseo_set_approval_mode: { title: 'AutoSEO Set Approval Mode', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  build_in_public_configure: { title: 'Build In Public Configure', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  resolve_approval: { title: 'Resolve Approval', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  dm_funnel_activate: { title: 'DM Funnel Activate', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  autoseo_auto_configure: { title: 'AutoSEO Auto Configure', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  autoseo_propose_topics: { title: 'AutoSEO Propose Topics', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  autoseo_mine_questions: { title: 'AutoSEO Mine Questions', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  autoseo_rising_phrases: { title: 'AutoSEO Rising Phrases', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  autoseo_generate_post: { title: 'AutoSEO Generate Post', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  autoseo_import_article: { title: 'AutoSEO Import Article', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  autoseo_import_batch: { title: 'AutoSEO Import Articles (batch)', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  keyword_research: { title: 'Keyword Research', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  keyword_add_to_plan: { title: 'Add Keyword To Plan', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_posts_from_source: { title: 'Create Posts From Source', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  get_source_status: { title: 'Get Source Status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_sources: { title: 'List Sources', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  create_dm_funnel: { title: 'Create DM Funnel', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  list_dm_funnels: { title: 'List DM Funnels', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_funnel_hits: { title: 'List Funnel Hits', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  reach_summary: { title: 'Reach Summary', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  reach_list_posts: { title: 'Reach Posts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  reach_get_post: { title: 'Reach Post Detail', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  reach_hints: { title: 'Reach Hints', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  list_creators: { title: 'List Creators', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  add_creator: { title: 'Add Creator', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  remove_creator: { title: 'Remove Creator', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  list_inspiration: { title: 'List Inspiration', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  add_inspiration: { title: 'Add Inspiration', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  update_inspiration: { title: 'Update Inspiration', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_hooks: { title: 'List Hooks', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  add_hook: { title: 'Add Hook', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  remove_hook: { title: 'Remove Hook', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  remove_inspiration: { title: 'Remove Inspiration', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  get_ai_usage: { title: 'Get AI Usage', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  create_video_spinoff: { title: 'Create Video Spin-off', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  create_slideshow_test_from_inspiration: { title: 'Create Slideshow Test', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  list_reaction_clips: { title: 'List Reaction Clips', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_reaction_clip: { title: 'Get Reaction Clip', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  add_reaction_clip: { title: 'Add Reaction Clip', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_reaction_video: { title: 'Create Reaction Video', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  get_reaction_video: { title: 'Get Reaction Video', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  research_app: { title: 'Research App', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  analyze_app_strategy: { title: 'Analyze App Strategy', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  copy_app_strategy: { title: 'Copy App Strategy', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  get_test_settings: { title: 'Get Test Settings', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  set_test_settings: { title: 'Set Test Settings', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  create_test_from_url: { title: 'Create Test From URL', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  list_clone_products: { title: 'List Clone Products', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  clone_from_url: { title: 'Clone From URL', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  list_tests: { title: 'List Tests', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  test_results: { title: 'Test Results', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  promote_winner: { title: 'Promote Winner', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};

/**
 * The sentence appended to every tool description so an agent knows, BEFORE it
 * calls, which permission tier the call needs and what a 403 will mean.
 */
export function capabilityNote(name: string): string {
  if (name === 'schedule_post' || name === 'create_trial_batch') {
    return 'CAPABILITY: `draft` when scheduledAt is omitted (creates a DRAFT that never goes out on its own); `publish` when scheduledAt is set, because the scheduler will push it to a live audience. A draft-scoped token that passes scheduledAt gets a 403, drop scheduledAt and hand the draft to a human.';
  }
  const cap = TOOL_CAPABILITIES[name] ?? 'read';
  if (cap === 'publish') {
    return 'CAPABILITY: `publish`: this can reach a LIVE AUDIENCE. A draft-scoped token gets a 403 here; a human must approve at timetopost.co instead.';
  }
  if (cap === 'draft') {
    return 'CAPABILITY: `draft`: creates content that cannot reach an audience on its own. Safe for a draft-only agent token.';
  }
  return 'CAPABILITY: `read`: side-effect-free.';
}

/**
 * Wraps an McpServer so every registered tool's description carries its
 * capability note and its annotations come from TOOL_ANNOTATIONS. Registration
 * sites below are untouched, so the parity test can keep parsing their
 * tool-name literals out of this file.
 *
 * Throws at registration time if a tool has no TOOL_ANNOTATIONS entry, so a
 * tool added later without one fails on server startup instead of shipping
 * silently unannotated.
 */
function withCapabilityNotes(target: McpServer): McpServer {
  return {
    ...target,
    registerTool: ((name: string, config: { description?: string; annotations?: ToolAnnotations }, handler: unknown) => {
      const annotations = TOOL_ANNOTATIONS[name as keyof typeof TOOL_CAPABILITIES];
      if (!annotations) {
        throw new Error(
          `registerTool('${name}'): no TOOL_ANNOTATIONS entry. Add one before registering this tool.`
        );
      }
      return (target.registerTool as unknown as (n: string, c: unknown, h: unknown) => unknown)(
        name,
        {
          ...config,
          description: `${config.description ?? ''} ${capabilityNote(name)}`.trim(),
          annotations: { ...annotations, ...config.annotations },
        },
        handler
      );
    }) as McpServer['registerTool'],
  } as McpServer;
}

const importArticleShape = {
  title: z.string().min(1).max(300).describe('Article title (max 300 chars)'),
  slug: z
    .string()
    .min(1)
    .max(200)
    .describe('Lowercase kebab-case URL slug, unique per site (a-z, 0-9, -). Deduped: a slug already live on the site is skipped.'),
  markdown: z
    .string()
    .min(1)
    .describe('The finished article body in Markdown. If faq is given and a question is not already in the body, an FAQ section is appended so the FAQ markup matches visible text.'),
  description: z.string().min(1).max(2000).describe('Meta description / excerpt (max 2000 chars)'),
  faq: z
    .array(z.object({ question: z.string().min(1), answer: z.string().min(1) }))
    .max(30)
    .optional()
    .describe('Optional FAQ pairs, rendered visibly and emitted as FAQPage JSON-LD'),
  publishAt: z
    .string()
    .describe('ISO 8601 datetime WITH timezone offset or Z, e.g. 2026-11-03T09:00:00+01:00. A past time publishes on the next scheduler tick.'),
  author: z.string().min(1).max(120).describe('Byline name (max 120 chars)'),
  canonicalSource: z.string().url().optional().describe('Optional absolute URL of the article if it already exists elsewhere; becomes the canonical URL'),
  tags: z.array(z.string().min(1)).max(50).optional().describe('Optional tags'),
};

export function registerTools(mcpServer: McpServer, apiFor: ApiFor) {
  // Every tool description gains its capability note; registration below is unchanged.
  const server = withCapabilityNotes(mcpServer);

  const api = (extra: unknown) => ({
    get: (path: string) => requestWithMcpHeader(apiFor(extra), 'GET', path),
    post: (path: string, body?: unknown) => requestWithMcpHeader(apiFor(extra), 'POST', path, body),
    put: (path: string, body?: unknown) => requestWithMcpHeader(apiFor(extra), 'PUT', path, body),
    patch: (path: string, body?: unknown) => requestWithMcpHeader(apiFor(extra), 'PATCH', path, body),
    delete: (path: string) => requestWithMcpHeader(apiFor(extra), 'DELETE', path),
  });

  server.registerTool(
    'whoami',
    {
      title: 'Who am I',
      description:
        "Return the authenticated TimeToPost user, bound organization and any org warning, plus THIS credential's capabilities (read / draft / publish) and canPublish. CALL THIS FIRST: a DRAFT-ONLY token can create drafts but is 403ed by every route that reaches a live audience (publish, schedule, approve, DM-send), so check canPublish before you plan any publishing step.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/auth/me'))
  );

  server.registerTool(
    'get_capabilities',
    {
      title: 'Capability map (start here)',
      description:
        "START HERE when mapping what TimeToPost can do. Returns the authoritative machine-readable capability map: post statuses + lifecycle, thread rules, per-platform platformData shapes, the engine-draft approval lifecycle and idempotency contract, the org/multi-account model (incl. the brand-vs-BrandVoice terminology distinction), metrics fields + ingestion cadence, AutoSEO, DM Funnels, the Weekly X Trend-Rider, the warm-outbound DM engager loop, backlink/email outreach, the link shortener + click analytics, Launch with TTP, the link-in-bio public profile, and THIS org's live connections including token-refresh semantics (e.g. X access tokens live 2h by design and refresh automatically at publish, a past expiresAt with hasRefreshCapability=true is normal, NOT a dead integration). It also returns `plan`: this workspace's tier and, on the free plan, the account cap, monthly post allowance, usage, reset date and upgradeUrl; read it before planning posts so you never schedule past the limit. Trust this over inferences from other tools' raw fields.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/capabilities'))
  );

  server.registerTool(
    'prompt_suggest',
    {
      title: 'Suggest a proven prompt structure',
      description:
        'Return ranked, evidence-labeled prompt scaffolds for the active organization. Call this before generating any post or short and start from the first result. Use POST_HOOK for post openings and VIDEO for short-video structures. Organization winners rank above source-cited best-practice templates only when confidence is medium or high.',
      inputSchema: {
        kind: z.enum(['POST_HOOK', 'VIDEO']),
        niche: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe('Optional niche used to prefer an exact or generic proven template.'),
        platform: z
          .enum([
            'instagram',
            'twitter',
            'youtube',
            'linkedin',
            'tiktok',
            'facebook',
            'wordpress',
            'medium',
            'pinterest',
            'reddit',
            'threads',
          ])
          .optional()
          .describe('Optional platform filter for organization winners and proven templates.'),
      },
    },
    async ({ kind, niche, platform }, extra) => {
      const query = new URLSearchParams({ kind });
      if (niche) query.set('niche', niche);
      if (platform) query.set('platform', platform);
      return toContent(
        await api(extra).get(`/api/prompt-library/suggest?${query.toString()}`)
      );
    }
  );

  server.registerTool(
    'prompt_library_list',
    {
      title: 'List the prompt library',
      description:
        'List the active organization prompt library, including visible system and organization templates plus learned winner evidence. Use prompt_suggest for the ranked generation default and this tool to inspect the complete inventory.',
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/prompt-library'))
  );

  server.registerTool(
    'list_integrations',
    {
      title: 'List connected accounts',
      description: 'List the social/platform integrations for the active org and their connection status. Kick requires exactly one explicitly selected integration id in accountIds and its trusted metadata.broadcasterUserId for its own channel. Each account also has accountProfileId (the account id used by the account details tools) and meta_summary (role and status from its account details, or null when none are set).',
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/integrations'))
  );

  server.registerTool(
    'get_tiktok_creator_info',
    {
      title: 'TikTok posting settings for an account',
      description:
        "Read a connected TikTok account's CURRENT posting settings, straight from TikTok. Call this before every TikTok schedule_post: it returns who the post would go out as (creator_nickname/creator_username), privacy_level_options (the ONLY audiences this account may be offered, so never present one that is missing from this list), comment_disabled/duet_disabled/stitch_disabled (a disabled interaction MUST be sent as false in platformData.tiktok, and must not be offered to the human as a choice), and max_video_post_duration_sec (the longest video this account may upload). Show these to the human, get their answers, and send those answers. TikTok requires this lookup per posting session and forbids caching it between sessions, so do not reuse an earlier response. accountId is the integration id from list_integrations; omit it when only one TikTok account is connected.",
      inputSchema: {
        accountId: z
          .string()
          .optional()
          .describe('Integration id of the TikTok account (from list_integrations). Optional when only one is connected.'),
      },
    },
    async ({ accountId }, extra) =>
      toContent(
        await api(extra).get(
          '/api/integrations/tiktok/creator-info' +
            (accountId ? `?accountId=${encodeURIComponent(accountId)}` : '')
        )
      )
  );

  // ── Collections + media ────────────────────────────────────────────────────
  // These four existed only on the hosted surface (PRs #383/#384). Without them
  // an npm/stdio MCP client cannot upload media AT ALL, which also breaks the
  // reference-image flow generate_short_video depends on. Keep both surfaces in
  // lockstep, mcp-parity.test.ts asserts it.

  server.registerTool(
    'add_to_collection',
    {
      title: 'Group an account into a collection',
      description:
        'Group a connected account into a collection (a named set of accounts, e.g. "clefdrills" spanning its X + Instagram). CREATES the collection if the name is new, so this is also how you create one. Then schedule_post can post to the whole group via its `collection` field. Pass accountId (an integration id from list_integrations) and collection (the group name). Pass an empty collection name to ungroup.',
      inputSchema: {
        accountId: z.string().describe('Integration id of the account to group (from list_integrations).'),
        collection: z.string().describe('Collection name. Created if it does not exist. Empty string ungroups.'),
      },
    },
    async ({ accountId, collection }, extra) =>
      toContent(
        await api(extra).post('/api/integrations/move-account', { accountId, groupName: collection })
      )
  );

  server.registerTool(
    'prepare_media_upload',
    {
      title: 'Start a media upload (step 1)',
      description:
        'STEP 1 of the media upload flow (use this for any real image/video; upload_media is only for tiny files). Returns a short-lived PRESIGNED upload URL you PUT the raw file bytes to yourself, outside MCP, with NO credentials (the signature is in the URL). Then call finalize_media_upload to register it and get the hosted publicUrl for schedule_post mediaUrls.\n\nFlow:\n1. prepare_media_upload { filename, contentType, size } -> { key, uploadUrl, publicUrl }\n2. PUT the bytes to uploadUrl, e.g. `curl -X PUT --data-binary @day01.mp4 -H "Content-Type: video/mp4" "<uploadUrl>"`. Send RAW bytes, do NOT base64-encode.\n3. finalize_media_upload { key, contentType, size }.\n\nsize must be the exact byte size. The uploadUrl expires shortly, so PUT immediately (prepare/PUT/finalize one file at a time).',
      inputSchema: {
        filename: z.string().describe('Original filename incl. extension, e.g. "day01.mp4".'),
        contentType: z
          .string()
          .describe('MIME type: image/jpeg|image/png|image/gif|image/webp|video/mp4|video/quicktime.'),
        size: z.number().describe('Exact file size in bytes.'),
      },
    },
    async ({ filename, contentType, size }, extra) =>
      toContent(await api(extra).post('/api/media/presign', { filename, contentType, size }))
  );

  server.registerTool(
    'finalize_media_upload',
    {
      title: 'Finish a media upload (step 3)',
      description:
        'STEP 3 of the media upload flow: call AFTER you have PUT the raw bytes to the presigned uploadUrl from prepare_media_upload. Registers the object as a MediaAsset and returns it; its publicUrl is what you pass to schedule_post mediaUrls. Pass the same key/contentType/size from step 1. Idempotent: re-finalizing the same key returns the existing asset.',
      inputSchema: {
        key: z.string().describe('The object key returned by prepare_media_upload.'),
        contentType: z.string().describe('Same MIME type used in prepare_media_upload.'),
        size: z.number().describe('Exact file size in bytes.'),
      },
    },
    async ({ key, contentType, size }, extra) =>
      toContent(await api(extra).post('/api/media/confirm', { key, contentType, size }))
  );

  server.registerTool(
    'upload_media',
    {
      title: 'Upload a small file inline',
      description:
        'Upload a SMALL image/video inline and get a hosted public URL for schedule_post mediaUrls. Only practical for tiny files: it carries the whole file as base64, ~1.35x the byte size. For ANY real photo or video (over ~100KB) use prepare_media_upload + finalize_media_upload instead. Instagram and TikTok REQUIRE hosted media (they cannot take a text-only post). Once a post using the media publishes, the file is auto-deleted 30 days later.',
      inputSchema: {
        filename: z.string().describe('Original filename incl. extension.'),
        contentType: z.string().describe('MIME type, e.g. image/png or video/mp4.'),
        dataBase64: z.string().describe('The file bytes, base64-encoded (no data: URI prefix).'),
      },
    },
    async ({ filename, contentType, dataBase64 }, extra) =>
      toContent(await api(extra).post('/api/media/upload', { filename, contentType, dataBase64 }))
  );

  server.registerTool(
    'connect_account_link',
    {
      title: 'Get a link to connect a social account',
      description:
        'Return a link the user opens in a browser to connect a social account via OAuth. The link deep-links into Settings and auto-opens the connect flow for the chosen provider. provider must be one of: ' +
        CONNECT_PROVIDERS.join('|') +
        '. Connecting requires a signed-in human clicking through the OAuth popup in a browser; an agent cannot complete it directly, so relay this link to the user and do not claim the account is connected until they confirm.',
      inputSchema: { provider: z.enum(CONNECT_PROVIDERS) },
    },
    async ({ provider }) => {
      const url = `${connectAppBaseUrl()}/dashboard/settings?tab=integrations&connect=${provider}`;
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                provider,
                url,
                instructions:
                  'Open this link in your browser and click Connect to authorize the account. This must be done by a signed-in human; it cannot be completed by an API.',
              },
              null,
              2
            ),
          },
        ],
        isError: false,
      };
    }
  );

  server.registerTool(
    'list_lemmy_communities',
    { title: 'List Lemmy Communities', description: 'List eligible local public communities for one Lemmy API v3 account. Follow nextCursor. Schedule with accountIds and platformData.lemmy {integrationId, communityId, title, url?}. Connect manually in settings; never send session tokens through chat or MCP.', inputSchema: { accountId: z.string().min(1), cursor: z.string().optional() } },
    async (args, extra) => toContent(await api(extra).get(`/api/integrations/lemmy/communities?${new URLSearchParams({ accountId: args.accountId, ...(args.cursor ? { cursor: args.cursor } : {}) })}`))
  );
  server.registerTool(
    'list_slack_channels',
    { title: 'List Slack channels', description: 'List joined channels for one Slack integration in the active workspace. Follow nextCursor and choose a channel. Schedule text/links with accountIds containing accountId and platformData.slack containing integrationId: accountId and channelId.', inputSchema: { accountId: z.string().min(1), cursor: z.string().optional() } },
    async (args, extra) => toContent(await api(extra).get(`/api/integrations/slack/channels?${new URLSearchParams({ accountId: args.accountId, ...(args.cursor ? { cursor: args.cursor } : {}) })}`))
  );

  server.registerTool(
    'list_boards',
    {
      title: 'List Pinterest boards',
      description:
        "List the active org's connected Pinterest account's boards (id, name, privacy, pin count). Call this before schedule_post with a pinterest platform target. Pinterest requires platformData.pinterest.boardId on every pin, and boardId must be one of the ids returned here. 404s if no Pinterest integration is connected.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/integrations/pinterest/boards'))
  );

  server.registerTool(
    'list_posts',
    {
      title: 'List posts',
      description:
        'List posts for the active org. Optionally filter by status. Account detail filters (account_role, device_type, warmed_up, account_meta) return only posts with at least one account whose details at publish match, and add targets (one row per account the post went to) to each post; include_targets adds them without filtering. Filter values come from list_account_meta_fields.',
      inputSchema: {
        status: z
          .enum(['DRAFT', 'SCHEDULED', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'PARTIAL'])
          .optional()
          .describe('Only return posts in this status'),
        account_role: z.string().optional().describe('Only posts sent to an account with this role at publish, e.g. satellite'),
        device_type: z.string().optional().describe('Only posts sent to an account with this device type at publish (farm pack workspaces)'),
        warmed_up: z.boolean().optional().describe('Only posts sent to an account that was warmed up (true) or not (false) at publish (farm pack workspaces)'),
        account_meta: z.record(z.string()).optional().describe('Any account detail field = value at publish, e.g. {"product": "clef"}. Custom keys as "custom.<key>"'),
        include_targets: z.boolean().optional().describe('Add targets to each post without filtering'),
        trial: z.boolean().optional().describe('true: only Instagram trial reels, as recorded at post time'),
      },
    },
    async ({ status, account_role, device_type, warmed_up, account_meta, include_targets, trial }, extra) => {
      const q = new URLSearchParams();
      if (account_role) q.set('account_role', account_role);
      if (device_type) q.set('device_type', device_type);
      if (typeof warmed_up === 'boolean') q.set('warmed_up', String(warmed_up));
      for (const [k, v] of Object.entries(account_meta ?? {})) q.set(`account_meta.${k}`, v);
      if (include_targets) q.set('include', 'targets');
      if (trial) q.set('trial', 'true');
      const result = await api(extra).get('/api/posts' + (q.toString() ? `?${q.toString()}` : ''));
      if (status && result.ok && result.data && typeof result.data === 'object') {
        const posts = (result.data as { posts?: any[] }).posts ?? [];
        const normalizedStatus = status.toLowerCase();
        return toContent({
          ...result,
          data: { posts: posts.filter((p) => String(p.status).toLowerCase() === normalizedStatus) },
        });
      }
      return toContent(result);
    }
  );

  server.registerTool(
    'get_post',
    {
      title: 'Get a post',
      description:
        'Fetch a single post by id (must belong to the active org): content, platforms, status (DRAFT|SCHEDULED|PUBLISHING|PUBLISHED|FAILED|PARTIAL), scheduledAt/publishedAt, mediaUrls, and platformData including per-platform published post ids/urls and thread segments. Use after publishing to confirm the post actually went out and to get platform permalinks. targets lists one row per account the post went to (status, url, platform post id, published_at) with meta: the account details pinned at publish (version, values and at_publish computed values such as warmed_up), or null when none were set.',
      inputSchema: { id: z.string().describe('Post id') },
    },
    async ({ id }, extra) => toContent(await api(extra).get(`/api/posts/${encodeURIComponent(id)}?include=meta`))
  );

  server.registerTool(
    'list_accounts',
    {
      title: 'List accounts with their details',
      description:
        'List the social accounts of the active org with their current account details (role, product, niche, status, custom fields, and warm-up, device and network fields in farm pack workspaces). Each account has an id (use it as account_id in the other account details tools), provider, handle, connected, integration_id, meta, computed values (such as account_age_days and warmed_up), meta_version and posts_count. Accounts that are not connected yet are listed too. Filters: provider, connected, and any account detail field = value (values from list_account_meta_fields).',
      inputSchema: {
        provider: z.string().optional().describe('Only accounts on this network, e.g. instagram'),
        connected: z.boolean().optional().describe('Only connected (true) or not connected (false) accounts'),
        warmed_up: z.boolean().optional().describe('Only warmed up (true) or not warmed up (false) accounts (farm pack workspaces)'),
        filters: z.record(z.string()).optional().describe('Account detail field = value, e.g. {"role": "satellite", "device_type": "android"}. Custom keys as "custom.<key>"'),
      },
    },
    async ({ provider, connected, warmed_up, filters }, extra) => {
      const q = new URLSearchParams();
      if (provider) q.set('provider', provider);
      if (typeof connected === 'boolean') q.set('connected', String(connected));
      if (typeof warmed_up === 'boolean') q.set('warmed_up', String(warmed_up));
      for (const [k, v] of Object.entries(filters ?? {})) q.set(k, v);
      return toContent(await api(extra).get('/api/accounts' + (q.toString() ? `?${q.toString()}` : '')));
    }
  );

  server.registerTool(
    'list_account_meta_fields',
    {
      title: 'List account detail fields',
      description:
        'List the account detail fields this workspace can use: key, label, type, allowed values, limits and format, plus the rules for custom fields and whether the farm pack is on. Call this before set_account_meta or bulk_set_account_meta: values must come from this list.',
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/accounts/meta/fields'))
  );

  server.registerTool(
    'get_account_meta',
    {
      title: 'Get account details',
      description:
        'Get the account details of one account: version, valid_from, valid_to, meta (the values) and computed values. Pass at (a date) to get the details as they were at that time.',
      inputSchema: {
        account_id: z.string().describe('Account id from list_accounts (or accountProfileId from list_integrations)'),
        at: z.string().optional().describe('Optional date, YYYY-MM-DD or ISO 8601. Omit for the current details'),
      },
    },
    async ({ account_id, at }, extra) =>
      toContent(await api(extra).get(`/api/accounts/${encodeURIComponent(account_id)}/meta` + (at ? `?at=${encodeURIComponent(at)}` : '')))
  );

  server.registerTool(
    'set_account_meta',
    {
      title: 'Set account details',
      description:
        ACCOUNT_META_WRITE_RULES +
        ' Sets account details on one account. Only the keys you send change; null clears a field; custom keys merge one by one (null deletes a key). mode "change" (default) starts a new version so posts already published keep the old details; mode "correction" fixes the current version in place and every post pinned to it follows. effective_from (a past date) backdates a change: it applies from that date until the next recorded version, and posts published in that range are re-pinned. Saving the same values writes nothing (changed: false).',
      inputSchema: {
        account_id: z.string().describe('Account id from list_accounts'),
        values: z.record(z.unknown()).describe('Field key = value, e.g. {"role": "satellite", "custom": {"theme_page_name": "Sight reading daily"}}'),
        mode: z.enum(['change', 'correction']).optional().describe('change (default): a new version from now or effective_from. correction: fix the current version in place'),
        effective_from: z.string().optional().describe('Optional past date (YYYY-MM-DD or ISO 8601) the change applies from. Future dates are rejected'),
        note: z.string().optional().describe('Optional short note on why the details changed'),
      },
    },
    async ({ account_id, values, mode, effective_from, note }, extra) =>
      toContent(await api(extra).patch(`/api/accounts/${encodeURIComponent(account_id)}/meta`, { values, mode, effective_from, note }))
  );

  server.registerTool(
    'bulk_set_account_meta',
    {
      title: 'Set account details on many accounts',
      description:
        ACCOUNT_META_WRITE_RULES +
        ' Sets the same account details on up to 200 accounts in one call, by account_ids or by filter (provider, collection_id, role, lifecycle_status, device_slot). Send values or preset_id. Every account must belong to the active org or nothing is written. Same mode, effective_from and note rules as set_account_meta. Returns per account { id, changed, version }.',
      inputSchema: {
        account_ids: z.array(z.string()).max(200).optional().describe('Account ids from list_accounts. Send this or filter'),
        filter: z
          .object({
            provider: z.string().optional(),
            collection_id: z.string().optional(),
            role: z.string().optional(),
            lifecycle_status: z.string().optional(),
            device_slot: z.string().optional(),
          })
          .optional()
          .describe('Select accounts by network, collection or current details. Send this or account_ids'),
        values: z.record(z.unknown()).optional().describe('Field key = value, as in set_account_meta. Send this or preset_id'),
        preset_id: z.string().optional().describe('Apply a saved preset instead of values'),
        mode: z.enum(['change', 'correction']).optional().describe('change (default) or correction'),
        effective_from: z.string().optional().describe('Optional past date the change applies from'),
        note: z.string().optional().describe('Optional short note'),
      },
    },
    async ({ account_ids, filter, values, preset_id, mode, effective_from, note }, extra) =>
      toContent(await api(extra).post('/api/accounts/meta/bulk', { account_ids, filter, values, preset_id, mode, effective_from, note }))
  );

  server.registerTool(
    'get_account_meta_history',
    {
      title: 'Account details history',
      description:
        "List every version of one account's details, newest first: valid_from, valid_to, values, who changed them (changed_by, changed_via ui, api, mcp, import or preset), change_note, amended_at for corrections, and changes (field, before, after) against the previous version.",
      inputSchema: { account_id: z.string().describe('Account id from list_accounts') },
    },
    async ({ account_id }, extra) => toContent(await api(extra).get(`/api/accounts/${encodeURIComponent(account_id)}/meta/history`))
  );

  server.registerTool(
    'get_analytics_by_meta',
    {
      title: 'Analytics by account details',
      description:
        'Compare post results by account details. Groups published posts (one row per account a post went to) by 1 or 2 fields of the account details pinned at publish, and returns per group n (posts with metrics), accounts, avg, median and sum of one metric. group_by accepts account detail fields from list_account_meta_fields, warmed_up (farm pack workspaces), provider, account (handle), custom.<key>, label.<key> (post labels), and test_id, variant, model (post testMeta; adds totals of posts, views, engagement, link clicks per group). Missing values are grouped as "not set". Default range: the last 90 days, 5,000 posts max. Example: group_by "device_type,warmed_up", metric "views".',
      inputSchema: {
        group_by: z.string().describe('1 or 2 fields, comma separated, e.g. "role" or "device_type,warmed_up"'),
        metric: z
          .enum(['views', 'reach', 'likes', 'comments', 'shares', 'saves', 'impressions', 'engagement_rate', 'views_1h', 'views_24h', 'views_72h', 'views_7d', 'views_30d', 'views_per_follower_24h'])
          .optional()
          .describe('Metric to compare. Default views'),
        from: z.string().optional().describe('Optional start date (YYYY-MM-DD or ISO 8601). Default 90 days before to'),
        to: z.string().optional().describe('Optional end date. Default now'),
        provider: z.string().optional().describe('Optional network filter, e.g. tiktok'),
        test_id: z.string().optional().describe('Optional: only posts of this test'),
      },
    },
    async ({ group_by, metric, from, to, provider, test_id }, extra) => {
      const q = new URLSearchParams({ group_by });
      if (metric) q.set('metric', metric);
      if (from) q.set('from', from);
      if (to) q.set('to', to);
      if (provider) q.set('provider', provider);
      if (test_id) q.set('test_id', test_id);
      return toContent(await api(extra).get(`/api/analytics/by-meta?${q.toString()}`));
    }
  );

  server.registerTool(
    'list_account_meta_presets',
    {
      title: 'List Account Detail Presets',
      description:
        'List the saved account detail presets of this workspace: id, name and values. Use a preset id as preset_id in bulk_set_account_meta; create one with save_account_meta_preset.',
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/accounts/meta/presets'))
  );

  server.registerTool(
    'get_account_stats',
    {
      title: 'Get Account Stats',
      description:
        'Get follower numbers of one account: followers per day (from stored snapshots) and followers at publish for its recent posts, with their view checkpoints. Account ids come from list_accounts. days sets how far back to look (default 90, max 365).',
      inputSchema: {
        account_id: z.string().describe('Account id from list_accounts.'),
        days: z.number().int().min(1).max(365).optional().describe('Optional number of days back, 1 to 365. Default 90.'),
      },
    },
    async ({ account_id, days }, extra) => {
      const q = new URLSearchParams();
      if (days !== undefined && days !== null) q.set('days', String(days));
      return toContent(await api(extra).get(`/api/accounts/${encodeURIComponent(account_id)}/stats` + (q.toString() ? `?${q.toString()}` : '')));
    }
  );

  server.registerTool(
    'lookup_source_code',
    {
      title: 'Look Up Source Code',
      description:
        'Look up one source code and see what it belongs to (an account or one post on one account) with its short link and click numbers. Accepts a bare code like k7m2qx or a source_detail like so-k7m2qx. Codes come from export_source_codes, get_post targets or list_accounts.',
      inputSchema: {
        code: z.string().describe('Source code or source_detail, e.g. so-k7m2qx.'),
      },
    },
    async ({ code }, extra) => toContent(await api(extra).get(`/api/source-codes/${encodeURIComponent(code)}`))
  );

  server.registerTool(
    'export_source_codes',
    {
      title: 'Export Source Codes',
      description:
        'Export every source code of this workspace as JSON rows (code, what it belongs to, account details, short link). Optional kind (all, post_target or account) and a from and to date to limit the rows. Use lookup_source_code for one code.',
      inputSchema: {
        kind: z.enum(['all', 'post_target', 'account']).optional().describe('Optional. all (default), post_target or account.'),
        from: z.string().optional().describe('Optional start date, YYYY-MM-DD or ISO 8601.'),
        to: z.string().optional().describe('Optional end date, YYYY-MM-DD or ISO 8601.'),
      },
    },
    async ({ kind, from, to }, extra) => {
      const q = new URLSearchParams();
      if (kind !== undefined && kind !== null) q.set('kind', String(kind));
      if (from !== undefined && from !== null) q.set('from', String(from));
      if (to !== undefined && to !== null) q.set('to', String(to));
      q.set('format', 'json');
      return toContent(await api(extra).get(`/api/source-codes/export?${q.toString()}`));
    }
  );

  server.registerTool(
    'get_conversions_summary',
    {
      title: 'Conversions Summary',
      description:
        'Summarize conversions (clicks, installs, signups, trials, purchases, revenue) per group, with the funnel and the step where most people drop off. group_by is account, post_target or one account detail such as niche, role or custom.<key> (see list_account_meta_fields). Default range: the last 30 days. modeled true spreads account level counts over post targets and needs group_by post_target; modeled rows are marked and never stored.',
      inputSchema: {
        from: z.string().optional().describe('Optional start date, YYYY-MM-DD.'),
        to: z.string().optional().describe('Optional end date, YYYY-MM-DD.'),
        app: z.string().optional().describe('Optional product slug, e.g. clef.'),
        group_by: z.string().optional().describe('account (default), post_target, or one account detail field.'),
        modeled: z.boolean().optional().describe('Optional. true needs group_by post_target.'),
      },
    },
    async ({ from, to, app, group_by, modeled }, extra) => {
      const q = new URLSearchParams();
      if (from !== undefined && from !== null) q.set('from', String(from));
      if (to !== undefined && to !== null) q.set('to', String(to));
      if (app !== undefined && app !== null) q.set('app', String(app));
      if (group_by !== undefined && group_by !== null) q.set('group_by', String(group_by));
      if (modeled !== undefined && modeled !== null) q.set('modeled', String(modeled));
      return toContent(await api(extra).get('/api/conversions/summary' + (q.toString() ? `?${q.toString()}` : '')));
    }
  );

  server.registerTool(
    'list_conversions',
    {
      title: 'List Conversions',
      description:
        'List the stored daily conversion rows: day, source code, app, platform, metric, value and feeder. Default range: the last 30 days, 10,000 rows at most (truncated says if more exist). Filter by code (so-xxxxxx), app or metric (click, install, first_open, signup, trial_start, purchase, revenue_usd_cents, refund).',
      inputSchema: {
        from: z.string().optional().describe('Optional start date, YYYY-MM-DD.'),
        to: z.string().optional().describe('Optional end date, YYYY-MM-DD.'),
        code: z.string().optional().describe('Optional source code, e.g. so-k7m2qx.'),
        app: z.string().optional().describe('Optional product slug.'),
        metric: z.string().optional().describe('Optional metric name.'),
      },
    },
    async ({ from, to, code, app, metric }, extra) => {
      const q = new URLSearchParams();
      if (from !== undefined && from !== null) q.set('from', String(from));
      if (to !== undefined && to !== null) q.set('to', String(to));
      if (code !== undefined && code !== null) q.set('code', String(code));
      if (app !== undefined && app !== null) q.set('app', String(app));
      if (metric !== undefined && metric !== null) q.set('metric', String(metric));
      return toContent(await api(extra).get('/api/conversions/daily' + (q.toString() ? `?${q.toString()}` : '')));
    }
  );

  server.registerTool(
    'save_account_meta_preset',
    {
      title: 'Save Account Detail Preset',
      description:
        'Values must come from list_account_meta_fields (field keys, allowed values and formats); unknown fields are rejected. Passwords, tokens, cookies, proxy logins, IP addresses, phone numbers and email addresses are rejected in every field, custom keys and notes. Save a named preset of account details to apply later with bulk_set_account_meta (preset_id). Returns the preset with its id.',
      inputSchema: {
        name: z.string().describe('Preset name.'),
        values: z.record(z.unknown()).describe('Field key = value, as in set_account_meta.'),
      },
    },
    async ({ name, values }, extra) => toContent(await api(extra).post('/api/accounts/meta/presets', { name, values }))
  );

  server.registerTool(
    'import_accounts',
    {
      title: 'Import Accounts',
      description:
        'Values must come from list_account_meta_fields (field keys, allowed values and formats); unknown fields are rejected. Passwords, tokens, cookies, proxy logins, IP addresses, phone numbers and email addresses are rejected in every field, custom keys and notes. Create or update accounts and their details in bulk (up to 500 rows). Each row: provider, handle, optional external_key, optional values (field key = value) and optional link_integration. Matches rows to existing accounts and reports per row what would change. dry_run defaults to true and writes nothing; send dry_run false to write. Run the dry run first and check the summary.',
      inputSchema: {
        rows: z.array(z.record(z.unknown())).describe('Rows to import, each { provider, handle, external_key?, values?, link_integration? }.'),
        dry_run: z.boolean().optional().describe('Default true: plan only, nothing is written. Send false to write.'),
      },
    },
    async ({ rows, dry_run }, extra) => toContent(await api(extra).post('/api/accounts/import', { rows, dry_run: dry_run !== false }))
  );

  server.registerTool(
    'push_conversions',
    {
      title: 'Push Conversions',
      description:
        'Write daily conversion counts per source code (up to 5000 rows). Each row: day (YYYY-MM-DD), source_detail (so-xxxxxx), app (product slug), platform (ios, android, web or all), metric (click, install, first_open, signup, trial_start, purchase, revenue_usd_cents, refund), value (whole number) and feeder. The same key again replaces the value. dry_run defaults to true and writes nothing; send dry_run false to write. Read back with list_conversions.',
      inputSchema: {
        rows: z.array(z.record(z.unknown())).describe('Rows { day, source_detail, app, platform?, metric, value, feeder? }.'),
        dry_run: z.boolean().optional().describe('Default true: validate and count only. Send false to write.'),
      },
    },
    async ({ rows, dry_run }, extra) => toContent(await api(extra).post('/api/conversions/daily', { rows, dry_run: dry_run !== false }))
  );

  server.registerTool(
    'set_custom_field_def',
    {
      title: 'Set Custom Field Definition',
      description:
        'Create or update a custom account detail field for this workspace by key. type is text, number, boolean or select; select needs options. Afterwards the field appears in list_account_meta_fields and can be set under custom in set_account_meta. Never put passwords, tokens, cookies, proxy logins, IP addresses, phone numbers or email addresses in any field.',
      inputSchema: {
        key: z.string().describe('2 to 40 characters: a-z, 0-9 and _, starting with a letter.'),
        label: z.string().describe('Display name.'),
        type: z.string().describe('text, number, boolean or select (see list_account_meta_fields for the current list).'),
        options: z.array(z.string()).optional().describe('Allowed values, required when type is select.'),
      },
    },
    async ({ key, label, type, options }, extra) => toContent(await api(extra).post('/api/accounts/meta/field-defs', { key, label, type, options }))
  );

  server.registerTool(
    'delete_custom_field_def',
    {
      title: 'Delete Custom Field Definition',
      description:
        'Delete a custom account detail field definition by key. Values already stored on accounts and in the history stay; the field only stops being offered and validated. Keys come from list_account_meta_fields.',
      inputSchema: {
        key: z.string().describe('Custom field key.'),
      },
    },
    async ({ key }, extra) => toContent(await api(extra).delete(`/api/accounts/meta/field-defs/${encodeURIComponent(key)}`))
  );

  server.registerTool(
    'set_bio_link',
    {
      title: 'Set Bio Link',
      description:
        'Set or clear the bio link of one account. url is the https destination the account bio should open; it is tagged with the account source code so clicks are counted. Send url null to remove the link. Account ids come from list_accounts; get_account_stats and lookup_source_code show the result.',
      inputSchema: {
        account_id: z.string().describe('Account id from list_accounts.'),
        url: z.string().nullable().describe('https URL, or null to remove the bio link.'),
      },
    },
    async ({ account_id, url }, extra) =>
      toContent(
        url === null
          ? await api(extra).delete(`/api/accounts/${encodeURIComponent(account_id)}/bio-link`)
          : await api(extra).put(`/api/accounts/${encodeURIComponent(account_id)}/bio-link`, { destination: url })
      )
  );

  server.registerTool(
    'schedule_post',
    {
      title: 'Schedule / draft a post',
      description:
        'DRIBBBLE: set platformData.dribbble.title (1 to 200 characters) and exactly one GIF/JPG/PNG image <=8MB, exactly 400x300 or 800x600. Select one account with image-upload permission via accountIds. No text-only posts, videos, or threads. Accepted uploads may be processing; uncertain delivery holds automatic retries. ' +
        'Create a post. Provide a future ISO scheduledAt to schedule it (omit for a draft). For an X Article, target only twitter and select exactly one X account. Set platformData.twitter.article.title and markdown; optional coverImageUrl must be one image URL also present in mediaUrls. Articles publish when scheduledAt is due. ' +
        'platforms are provider keys like "instagram", "tiktok", "twitter", "pinterest". For TIKTOK, platformData.tiktok is REQUIRED and every field in it must be an answer YOU GOT FROM THE HUMAN: who can see the post (privacy), whether comments, duet and stitch are allowed, and whether it promotes their own brand or a third party. Never invent, assume or default those values, and never carry them over from a previous post: TikTok requires the creator to choose them with nothing pre-selected. Call get_tiktok_creator_info first to see the audiences this account may pick and which interactions it has switched off. An incomplete block is rejected naming the fields still missing; in a mixed request only TikTok is refused and the other platforms are still scheduled. TikTok needs mediaUrls and posts to ONE TikTok account at a time. For PINTEREST, mediaUrls must contain exactly one image URL, and platformData.pinterest.boardId is REQUIRED, call list_boards first to get a valid boardId; content becomes the pin description (≤500 chars), platformData.pinterest.title is the pin title (≤100 chars). Optional brand: a niche/play attribution tag for per-play engagement rollups (auto-registers; see list_brands). NOT the AI BrandVoice writing-style profile. ' +
        'YOUTUBE SHORTS: set platformData.youtube.short=true to publish a YouTube Short (there is no separate Shorts API: the video must be vertical or square and at most 3 minutes, otherwise it is refused with a plain error). The title is optional and defaults to the first line of content (max 100 chars); #Shorts is appended to the description if missing; privacy defaults to private (platformData.youtube.privacyStatus). The published URL is stored as https://youtube.com/shorts/<id>. ' +
        'KICK CHAT: one plain-text message, at most 500 grapheme clusters and 2048 UTF-8 bytes, sent as the connected customer to their own channel only. Select exactly one Kick integration from list_integrations in accountIds and set platformData.kick = {integrationId: that id, broadcasterUserId: its metadata.broadcasterUserId}. Do not invent a channel ID or choose an arbitrary audience. No feed posts, video, media, threads, or other unsupported post fields. An uncertain send is held for review and must never be automatically resubmitted. ' +
        WRITING_STYLE_GUIDELINE,
      inputSchema: z.object({
        content: z.string().describe('Post text/caption. For an X Article, this must exactly match platformData.twitter.article.markdown.'),
        platforms: z.array(z.string()).min(1).describe('Target platform provider keys, including kick for own-channel chat'),
        accountIds: z.array(z.string().min(1)).min(1).optional().describe('Explicit integration ids (`id` from list_integrations, or `integration_id` from list_accounts). Kick and Dribbble each require exactly one selected account of that provider.'),
        collection: z.string().min(1).optional().describe('Named group of accounts; Kick still requires its explicit accountIds selection.'),
        allAccounts: z.boolean().optional().describe('Explicit fan-out for supported providers; never replaces the required Kick account selection.'),
        scheduledAt: z
          .string()
          .regex(/\d{2}:\d{2}.*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i, TZ_MESSAGE)
          .optional()
          .describe('ISO 8601 timestamp in the future, with Z or an offset such as +02:00; omit to save as a draft'),
        mediaUrls: z.array(z.string()).optional().describe('Optional media URLs'),
        thread: z
          .array(z.string().min(1).max(280))
          .max(24)
          .optional()
          .describe('X/Twitter thread: tweets 2..N published as chained replies to content'),
        firstComment: firstCommentInput.optional().describe(FIRST_COMMENT_DESCRIPTION),
        dmFunnel: dmFunnelInput.optional().describe(DM_FUNNEL_DESCRIPTION),
        labels: labelsInput.optional().describe(LABELS_DESCRIPTION),
        platformData: z
          .object({
            hashnode: z.object({
              title: z.string().trim().min(1),
              tags: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)).max(15).optional(),
              originalArticleURL: z.string().url().optional(),
              isDelisted: z.boolean().optional(),
            }).strict().optional().describe('Hashnode requires an owned Pro publication. Content is Markdown; title is required. No attachments or thread.'),
            twitter: z.object({
              replyToTweetId: z.string().regex(/^[0-9]{1,19}$/).optional().describe('Parent X post ID for one reply. X only, exactly one explicit accountIds entry, no Article or thread. Omit scheduledAt for human review. Self-service API replies require the parent author to mention the replying account or quote its post; Enterprise differs. A rejected reply never becomes a standalone post.'),
              article: z.object({ title: z.string().trim().min(1).describe('Required X Article title.'), markdown: z.string().min(1).describe('Required Markdown body, preserved as an X DraftJS markdown entity; maximum 10,000 weighted characters.'), coverImageUrl: z.string().url().optional().describe('Optional cover image URL; include this same URL in mediaUrls.') }).strict().optional().describe('X Article options. Schedule using scheduledAt; Articles publish when due. X Articles must be the only target platform.'),
            }).strict().optional(),
            listmonk: z.object({
              subject: z.string().trim().min(1).max(998).regex(/^[^\r\n]+$/),
              contentType: z.enum(['plain', 'html']).default('plain'),
            }).strict().optional().describe('Required for Listmonk: email subject and body format. content is the email body; select exactly one mailing list via accountIds. No attachments or threads.'),
            dribbble: z.object({ title: z.string().trim().min(1).max(200) }).strict().optional(),
            mastodon: z.object({ visibility: z.enum(['private', 'unlisted', 'public']).optional() }).strict().optional().describe('Defaults to followers only (private).'),
            pixelfed: z.object({ visibility: z.enum(['private', 'unlisted', 'public']).optional() }).strict().optional().describe('Defaults to public. Pixelfed posts need 1 to 4 images.'),
            lemmy: z.object({ integrationId: z.string().min(1), communityId: z.number().int().positive(), title: z.string().min(1).max(200), url: z.string().url().optional() }).strict().optional(),
            twitch: z.object({ integrationId: z.string().min(1), broadcasterId: z.string().regex(/^\d+$/), sharedChatAcknowledged: z.literal(true) }).strict().describe('Own-channel text chat, maximum 500 characters; no attachments or threads. Acknowledge that user-token messages reach every Shared Chat session channel.').optional(),
            instagram: z.object({ isStory: z.boolean().optional(), isTrialReel: z.boolean().optional(), trialGraduation: z.enum(['MANUAL', 'SS_PERFORMANCE']).optional(), variantOf: z.string().trim().min(1).max(120).optional(), variantChanges: z.array(z.enum(['text_position', 'hook', 'audio'])).max(3).optional() }).strict().optional().describe('Instagram options. isStory=true posts as a Story: exactly one image or video, no caption, no first comment, no DM funnel. isTrialReel=true posts a trial reel (shown to non-followers first; exactly one video; trialGraduation MANUAL by default or SS_PERFORMANCE). The API cannot report trial status later, so it is recorded at post time (list_posts trial=true, get_post_metrics trial). Instagram has no API to graduate a trial reel: with MANUAL a person graduates it in the Instagram app, so use SS_PERFORMANCE for automatic runs. variantOf = id of the original post and variantChanges (text_position|hook|audio) feed the UGC variants comparison.'),
            youtube: z.object({ privacyStatus: z.enum(['private', 'unlisted', 'public']).optional().describe('Defaults to private.'), short: z.boolean().optional().describe('Publish as a YouTube Short: vertical or square video, at most 3 minutes.'), title: z.string().trim().max(100).optional().describe('Optional; defaults to the first line of content, max 100 chars.') }).strict().optional().describe('YouTube options. short=true publishes a Short; #Shorts is appended to the description if missing.'),
            slack: z.object({ integrationId: z.string().min(1), channelId: z.string().regex(/^[CG][A-Z0-9]{8,}$/) }).strict().optional(),
            kick: z.object({ integrationId: z.string().min(1), broadcasterUserId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().optional().describe('Own-channel chat only. Use the selected integration id and its trusted metadata.broadcasterUserId from list_integrations.'),
            gmb: z.object({
              topicType: z.literal('STANDARD').optional(),
              languageCode: z.string().max(35).optional(),
              callToAction: z.object({
                actionType: z.enum(['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL']),
                url: z.string().url().optional().describe('Public HTTPS URL; omit for CALL.'),
              }).strict().optional(),
            }).strict().optional().describe('Google Business Profile standard update: text up to 1500 characters, at most one JPEG/PNG photo. Choose connected accountIds; never supply a location ID.'),
            pinterest: z
              .object({
                boardId: z.string().describe('Required. Get valid ids from list_boards.'),
                title: z.string().max(100).optional().describe('Pin title, ≤100 chars'),
                link: z.string().optional().describe('Destination URL the pin links to'),
                altText: z.string().max(500).optional().describe('Accessibility alt text, ≤500 chars'),
                dominantColor: z.string().optional().describe('Optional hex color hint, e.g. "#6B4F3B"'),
              })
              .optional()
              .describe('Required when pinterest is a target platform'),
            tiktok: z
              .object({
                privacy: z
                  .enum(['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'])
                  .describe(
                    'Who can see the post, chosen by the human. Must be one get_tiktok_creator_info lists for this account.'
                  ),
                allowComments: z.boolean().describe('Human said comments are allowed. Send false if they did not say yes, or if the account has comments disabled.'),
                allowDuet: z.boolean().describe('Human said Duet is allowed. Videos only; false for photo posts and for accounts with duet disabled.'),
                allowStitch: z.boolean().describe('Human said Stitch is allowed. Videos only; false for photo posts and for accounts with stitch disabled.'),
                yourBrand: z.boolean().describe('Human declared the post promotes themselves or their own business.'),
                brandedContent: z.boolean().describe('Human declared the post promotes a third party. Cannot be combined with privacy SELF_ONLY.'),
              })
              .optional()
              .describe(
                'REQUIRED when tiktok is a target platform. Every value must come from the human, asked for this post. Do not invent them.'
              ),
          })
          .strict()
          .optional()
          .describe('Platform-specific fields, including required Kick account and own-channel binding'),
        brand: z
          .string()
          .max(60)
          .optional()
          .describe('Brand/niche tag for per-play engagement rollups (auto-registers)'),
      }).strict(),
    },
    async ({ content, platforms, accountIds, collection, allAccounts, scheduledAt, mediaUrls, thread, firstComment, dmFunnel, labels, platformData, brand }, extra) =>
      toContent(
        await api(extra).post('/api/posts', {
          content,
          platforms,
          accountIds,
          collection,
          allAccounts,
          scheduledAt,
          mediaUrls,
          thread,
          firstComment,
          dmFunnel,
          labels,
          platformData,
          brand,
        })
      )
  );

  server.registerTool(
    'check_post',
    {
      title: 'Check a post before creating it',
      description:
        'Check a post BEFORE creating it. Read-only: nothing is saved or sent. Returns warnings for reach rules: a link in an X post (put it in the first reply), the same text or the same media going to several accounts or already used on another one, an Instagram trial reel that is not exactly one video, accounts that are not connected, and in some workspaces an Instagram video that is not a trial reel. Media is matched by URL, so a re-uploaded copy of a file is not detected. schedule_post runs the same checks and returns them as warnings.',
      inputSchema: {
        content: z.string().optional().describe('Draft text.'),
        mediaUrls: z.array(z.string()).optional().describe('Draft media URLs.'),
        accountIds: z.array(z.string()).optional().describe('Target accounts (`id` from list_integrations, or `integration_id` from list_accounts). Send this or platforms.'),
        platforms: z.array(z.string()).optional().describe('Provider keys; checks every connected account on them.'),
        platformData: z.record(z.unknown()).optional().describe('Same instagram and twitter blocks as schedule_post.'),
        postId: z.string().optional().describe('When re-checking an existing post, its id, so it is not compared with itself.'),
      },
    },
    async (args, extra) => toContent(await api(extra).post('/api/posts/check', args))
  );

  server.registerTool(
    'create_trial_batch',
    {
      title: 'Create a batch of Instagram trial reels',
      description:
        'Test hooks on Instagram: one video and up to 5 hook captions become that many posts on ONE connected Instagram account, each a Trial Reel (isTrialReel=true) with variantChanges=["hook"] and a shared variantOf. With scheduledAt they are scheduled from that time (perDay a day, hoursBetween apart; perRound posts per round, then restDaysBetweenRounds empty days). Without scheduledAt they are created as drafts only. Instagram has no API to graduate a trial reel: keep MANUAL to graduate in the Instagram app, or send trialGraduation=SS_PERFORMANCE for automatic runs. If one post is refused the batch stops and lists what already exists, so check list_posts before retrying: calling twice makes duplicates.',
      inputSchema: {
        accountId: z.string().min(1).describe('The connected Instagram account (`id` from list_integrations, or `integration_id` from list_accounts).'),
        videoUrl: z.string().url().describe('publicUrl of the one video.'),
        hooks: z.array(z.string().min(1)).min(1).max(5).describe('One caption hook per post, 1 to 5, all different.'),
        caption: z.string().optional().describe('Optional text placed under every hook.'),
        scheduledAt: z.string().optional().describe('First post time, ISO 8601 with Z or an offset. Omit for drafts.'),
        perRound: z.number().int().min(1).max(5).optional().describe('Posts per round. Default 5.'),
        perDay: z.number().int().min(1).max(5).optional().describe('Posts per day. Default 2.'),
        hoursBetween: z.number().min(1).max(12).optional().describe('Hours between posts of one day. Default 6.'),
        restDaysBetweenRounds: z.number().int().min(0).max(14).optional().describe('Empty days between rounds. Default 2.'),
        trialGraduation: z.enum(['MANUAL', 'SS_PERFORMANCE']).optional().describe('Default MANUAL.'),
        variantOf: z.string().max(120).optional().describe('Post id of the original video. Default: a new batch id.'),
        testMeta: z.record(z.unknown()).optional().describe('Test attribution; variant H1..H5 is set per post.'),
        brand: z.string().max(60).optional().describe('Brand tag.'),
        createdBy: z.string().optional().describe('Required agent or lane name in protected workspaces.'),
      },
    },
    async (args, extra) => toContent(await api(extra).post('/api/posts/trial-batch', args))
  );

  server.registerTool(
    'publish_post',
    {
      title: 'Publish a post now',
      description:
        'Queue an existing draft/scheduled/failed post for immediate publishing on the next scheduler tick (must belong to the active org). Uses the real scheduler/provider pipeline; records become PUBLISHED only after platform publishing succeeds.',
      inputSchema: { id: z.string().describe('Post id') },
    },
    async ({ id }, extra) =>
      toContent(await api(extra).post(`/api/posts/${encodeURIComponent(id)}/publish`))
  );

  server.registerTool(
    'update_post',
    {
      title: 'Update / reschedule a post',
      description:
        'Edit a draft or scheduled post IN PLACE: same post id, no delete and re-create. Send only what changes. scheduledAt moves it to a new future time (ISO 8601 with Z or an offset such as +02:00) and also schedules a draft; draft=true takes it out of the queue. content replaces the text, mediaUrls replaces the media list, accountIds replaces the target accounts (ids from list_integrations; an account may be added only on networks that need no extra per-post choices, such as X, LinkedIn, Facebook, Instagram, Threads, Bluesky, Mastodon, Telegram, Discord, Farcaster). The same per-network limits as schedule_post apply. Published, publishing and failed posts cannot be edited (409). The old time can no longer fire once the call returns; the post publishes at the new time. Moving a draft into the queue counts toward the plan post limit; moving an already scheduled post does not.',
      inputSchema: z.object({
        postId: z.string().min(1).describe('Post id (from schedule_post or list_posts)'),
        scheduledAt: z
          .string()
          .regex(/\d{2}:\d{2}.*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i, TZ_MESSAGE)
          .optional()
          .describe('New future time, ISO 8601 with Z or an offset such as +02:00'),
        draft: z.literal(true).optional().describe('true: unschedule it and keep it as a draft'),
        content: z.string().optional().describe('Replacement text/caption'),
        mediaUrls: z.array(z.string().min(1)).optional().describe('Replacement media list ([] removes all media)'),
        accountIds: z.array(z.string().min(1)).min(1).optional().describe('Replacement target account ids (`id` from list_integrations, or `integration_id` from list_accounts)'),
        firstComment: firstCommentInput.nullable().optional().describe('Replacement first comment (same shape as schedule_post). null or "" removes it.'),
        dmFunnel: dmFunnelInput.nullable().optional().describe('Add or edit the post\'s Instagram DM funnel (same shape as schedule_post dmFunnel); null pauses it. Works on published posts too (live at once).'),
        labels: labelsInput.nullable().optional().describe('Replaces the post labels (same shape as schedule_post labels); null removes them. Works on any post state.'),
      }).strict(),
    },
    async ({ postId, ...changes }, extra) =>
      toContent(await api(extra).patch(`/api/posts/${encodeURIComponent(postId)}`, changes))
  );

  server.registerTool(
    'cancel_post',
    {
      title: 'Cancel / delete a post',
      description: 'Delete a post (e.g. to cancel a scheduled one). Must belong to the active org.',
      inputSchema: { id: z.string().describe('Post id') },
    },
    async ({ id }, extra) =>
      toContent(await api(extra).delete(`/api/posts/${encodeURIComponent(id)}`))
  );

  server.registerTool(
    'get_engagement_summary',
    {
      title: 'Engagement summary',
      description: 'Aggregated engagement metrics for the active org.',
      inputSchema: {},
    },
    async (_args, extra) =>
      toContent(await api(extra).get('/api/analytics/engagement-summary'))
  );

  server.registerTool(
    'get_optimal_times',
    {
      title: 'Optimal posting times',
      description: 'Suggested best posting times based on the org’s historical performance.',
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/analytics/optimal-times'))
  );

  server.registerTool(
    'scheduler_status',
    {
      title: 'Scheduler health',
      description:
        "Health of the background post scheduler. Returns when it last ticked and recent failure counts; check it when scheduled posts are late.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/scheduler/status'))
  );

  /**
   * create_digest_drafts + create_drafts (TIM-97 naming audit, §2): the same
   * generic batch-draft-creation handler registered under two tool names. The
   * mechanism was never digest-specific (sourceKind is just a label on the
   * batch); create_digest_drafts is kept forever for existing integrations,
   * create_drafts is the accurate, non-digest-implying alias for new callers.
   * Keep both registrations byte-for-byte identical apart from name/title:
   * the MCP surface-parity test asserts the hosted and npm tool lists match.
   */
  const createDraftsInputSchema = {
    external_ref: z.string().min(1).describe('Engine-side id for idempotency (e.g. digest id)'),
    brand: z
      .string()
      .optional()
      .describe(
        'Brand/niche ATTRIBUTION TAG for per-play engagement rollups (e.g. "emplaw-watchdog"), auto-registers on first use, see list_brands. NOT the AI BrandVoice writing-style profile (GET/PATCH /api/ai/brand-voice); an org has one BrandVoice but can tag posts with many brands.'
      ),
    variants: z
      .array(
        z.object({
          platform: z.string().describe('Provider key or alias (x_thread → twitter)'),
          segments: z.array(z.string().min(1)).min(1).max(24),
          link: z.string().optional(),
          media: z
            .array(z.object({ url: z.string(), alt: z.string().optional() }))
            .optional(),
          schedule_hint: z
            .string()
            .optional()
            .describe('"optimal" or a future ISO datetime'),
          account_ids: z
            .array(z.string())
            .optional()
            .describe(
              'Integration id(s) from list_integrations the approved post must target. REQUIRED when the org has more than one connected account on this platform, otherwise approval is refused as ambiguous.'
            ),
        })
      )
      .min(1)
      .max(20),
  };

  const createDraftsHandler = async (
    { external_ref, brand, variants }: {
      external_ref: string;
      brand?: string;
      variants: Array<{
        platform: string;
        segments: string[];
        link?: string;
        media?: Array<{ url: string; alt?: string }>;
        schedule_hint?: string;
        account_ids?: string[];
      }>;
    },
    extra: unknown
  ) =>
    toContent(
      await api(extra).post('/api/drafts/batch', {
        externalRef: external_ref,
        brand,
        sourceKind: 'digest',
        variants: variants.map((v) => ({
          platform: v.platform,
          segments: v.segments,
          link: v.link,
          media: v.media,
          scheduleHint: v.schedule_hint,
          accountIds: v.account_ids,
        })),
      })
    );

  server.registerTool(
    'create_digest_drafts',
    {
      title: 'Create engine drafts (pending approval)',
      description:
        'Submit a batch of platform drafts for one engine artifact (e.g. a digest issue). Drafts are ALWAYS created pending_approval and NEVER auto-publish, a human must approve_draft (or use the dashboard) first. Idempotent on external_ref: resends update still-pending drafts, never duplicate or resurrect decided ones, and never overwrite a pending draft a human edited in the dashboard. platform accepts provider keys (twitter|linkedin|instagram|tiktok|wordpress|...) plus aliases x/x_post/x_thread (→ twitter). segments: 1 element = single post; 2+ on twitter = thread. link is appended to the final segment at approval when absent. schedule_hint: "optimal" or a future ISO datetime. account_ids: integration id(s) from list_integrations the post must target; REQUIRED when the org has several connected accounts on the platform, or approval is refused as ambiguous. ' +
        'Alias: create_drafts is the same tool under a name that doesn\'t imply "digest-only", the mechanism is generic to any engine artifact. ' +
        WRITING_STYLE_GUIDELINE,
      inputSchema: createDraftsInputSchema,
    },
    createDraftsHandler
  );

  server.registerTool(
    'create_drafts',
    {
      title: 'Create engine drafts (pending approval)',
      description:
        'Call prompt_suggest first and base the prompt on the top result. Submit a batch of platform drafts for one engine artifact (a digest issue, a generated content batch, anything). Drafts are ALWAYS created pending_approval and NEVER auto-publish, a human must approve_draft (or use the dashboard) first. Idempotent on external_ref: resends update still-pending drafts, never duplicate or resurrect decided ones, and never overwrite a pending draft a human edited in the dashboard. platform accepts provider keys (twitter|linkedin|instagram|tiktok|wordpress|...) plus aliases x/x_post/x_thread (→ twitter). segments: 1 element = single post; 2+ on twitter = thread. link is appended to the final segment at approval when absent. schedule_hint: "optimal" or a future ISO datetime. account_ids: integration id(s) from list_integrations the post must target; REQUIRED when the org has several connected accounts on the platform, or approval is refused as ambiguous. ' +
        'This is the same underlying batch-draft mechanism as create_digest_drafts (kept for existing integrations), this name drops the misleading "digest" implication; prefer this name for new integrations. ' +
        WRITING_STYLE_GUIDELINE,
      inputSchema: createDraftsInputSchema,
    },
    createDraftsHandler
  );

  server.registerTool(
    'import_posts_csv',
    {
      title: 'Import posts CSV (drafts only)',
      description:
        'Import a CSV of posts as DRAFTS ONLY. Nothing is scheduled or published. dry_run true validates each row and writes nothing: supported network, a connected account in this org, the per-network character limit, the date, and media URL syntax. dry_run false creates pending drafts through the same path as create_drafts. Columns: text, scheduled_at, timezone, network, account, media_urls, first_comment, link, tags. Header names are case-insensitive. Also accepts calendar export headers (Message, Social network, Social profile, Date, Time) and a Postiz posts JSON object ({ posts: [...] } with content, publishDate, and integration). Duplicates match account, scheduled time, and a hash of the text. At most 200 rows and 1 MB per request. Rejected rows come back as rejectedCsv. first_comment is posted as the first comment under the post after it publishes, on networks that allow it (X, Bluesky, Mastodon, Pixelfed, Telegram, Slack; Instagram, Threads and Facebook only once their comment permission is granted). tags are stored on the draft and are not published. A status column is ignored.',
      inputSchema: {
        csv: z.string().min(1).describe('UTF-8 CSV text, or a Postiz posts JSON object. Max 1 MB and 200 data rows.'),
        dry_run: z.boolean().describe('true validates only. false creates drafts. Never schedules or publishes.'),
        default_timezone: z.string().optional().describe('IANA timezone used when a row has a date without an offset and no timezone column. Example: Europe/Paris.'),
      },
    },
    async ({ csv, dry_run, default_timezone }, extra) =>
      toContent(
        await api(extra).post('/api/drafts/import-csv', {
          csv,
          dryRun: dry_run,
          defaultTimezone: default_timezone,
        })
      )
  );

  const articleIdSchema = z.string().min(1).describe('Article or article draft id');
  const articleExpectedUpdatedAtSchema = z
    .string()
    .datetime()
    .describe('Current updatedAt timestamp from the latest read, used to prevent overwriting concurrent edits');
  const articleEditableFields = {
    expectedUpdatedAt: articleExpectedUpdatedAtSchema,
    title: z.string().min(1).max(200).optional().describe('Article title, up to 200 characters'),
    excerpt: z.string().max(500).optional().describe('Article excerpt, up to 500 characters'),
    bodyMarkdown: z.string().max(65000).optional().describe('Markdown article body, up to 65,000 characters'),
    tags: z
      .array(z.string().min(1).max(50))
      .max(20)
      .optional()
      .describe('Up to 20 article tags, each up to 50 characters'),
  };

  server.registerTool(
    'read_article_draft',
    {
      title: 'Read Article Draft',
      description: 'Read an AutoSEO article draft by id, including its editable content and updatedAt concurrency timestamp.',
      inputSchema: {
        draft_id: articleIdSchema.describe('Article draft id'),
      },
    },
    async ({ draft_id }, extra) =>
      toContent(await requestWithMcpHeader(apiFor(extra), 'GET', `/api/articles/drafts/${encodeURIComponent(draft_id)}`))
  );

  server.registerTool(
    'edit_article_draft',
    {
      title: 'Edit Article Draft',
      description: 'Edit an AutoSEO article draft. Supply expectedUpdatedAt from the latest read to prevent lost updates.',
      inputSchema: {
        draft_id: articleIdSchema.describe('Article draft id'),
        ...articleEditableFields,
      },
    },
    async ({ draft_id, expectedUpdatedAt, title, excerpt, bodyMarkdown, tags }, extra) =>
      toContent(
        await requestWithMcpHeader(apiFor(extra), 'PATCH', `/api/articles/drafts/${encodeURIComponent(draft_id)}`, {
          expectedUpdatedAt,
          title,
          excerpt,
          bodyMarkdown,
          tags,
        })
      )
  );

  server.registerTool(
    'review_article_draft',
    {
      title: 'Review Article Draft',
      description: 'Request editorial review of an AutoSEO article draft. This may use external sources to verify article claims.',
      inputSchema: {
        draft_id: articleIdSchema.describe('Article draft id'),
      },
    },
    async ({ draft_id }, extra) =>
      toContent(
        await requestWithMcpHeader(apiFor(extra), 'POST', `/api/articles/drafts/${encodeURIComponent(draft_id)}/review`)
      )
  );

  server.registerTool(
    'list_articles',
    {
      title: 'List Articles',
      description:
        'List articles. Optionally filter by siteId, status (scheduled, generating, publishing, published, failed) ' +
        'and source (generated or import), and select a page. Use source "import" with status "scheduled" to inspect ' +
        'the queue of imported articles waiting for their publishAt.',
      inputSchema: {
        siteId: z.string().min(1).optional().describe('Optional connected AutoSEO site id'),
        status: z.enum(['scheduled', 'generating', 'publishing', 'published', 'failed']).optional().describe('Optional status filter'),
        source: z.enum(['generated', 'import']).optional().describe('Optional origin filter: generated by AutoSEO or imported'),
        page: z.number().int().min(1).optional().describe('Results page, starting at 1'),
        pageSize: z.number().int().min(1).max(100).optional().describe('Results per page, up to 100'),
      },
    },
    async ({ siteId, status, source, page, pageSize }, extra) => {
      const params = new URLSearchParams();
      if (siteId) params.set('siteId', siteId);
      if (status) params.set('status', status);
      if (source) params.set('source', source);
      if (page !== undefined) params.set('page', String(page));
      if (pageSize !== undefined) params.set('pageSize', String(pageSize));
      const query = params.toString();
      return toContent(await requestWithMcpHeader(apiFor(extra), 'GET', `/api/articles${query ? `?${query}` : ''}`));
    }
  );

  server.registerTool(
    'get_article',
    {
      title: 'Get Article',
      description: 'Get a published article by id, including its current updatedAt concurrency timestamp.',
      inputSchema: {
        article_id: articleIdSchema.describe('Published article id'),
      },
    },
    async ({ article_id }, extra) =>
      toContent(await requestWithMcpHeader(apiFor(extra), 'GET', `/api/articles/${encodeURIComponent(article_id)}`))
  );

  server.registerTool(
    'update_article',
    {
      title: 'Update Live Article',
      description:
        'HUMAN GATE: update an already-published live article. Only call this after the user has explicitly asked to change the live article. Supply expectedUpdatedAt from the latest get_article response to prevent lost updates.',
      inputSchema: {
        article_id: articleIdSchema.describe('Published article id'),
        ...articleEditableFields,
        referenceUrls: z
          .array(z.string().url().max(2000))
          .max(5)
          .optional()
          .describe('Optional, up to 5 public https pages that back facts in the edited text'),
      },
    },
    async ({ article_id, expectedUpdatedAt, title, excerpt, bodyMarkdown, tags, referenceUrls }, extra) =>
      toContent(
        await requestWithMcpHeader(apiFor(extra), 'PATCH', `/api/articles/${encodeURIComponent(article_id)}`, {
          expectedUpdatedAt,
          title,
          excerpt,
          bodyMarkdown,
          tags,
          ...(referenceUrls?.length ? { referenceUrls } : {}),
        })
      )
  );

  server.registerTool(
    'list_drafts',
    {
      title: 'List engine drafts',
      description:
        'List engine-submitted drafts for the active org. Optional status (PENDING|APPROVED|REJECTED|POSTED) and brand filters. POSTED drafts carry a postId you can follow with get_post.',
      inputSchema: {
        status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'POSTED']).optional(),
        brand: z.string().optional(),
      },
    },
    async ({ status, brand }, extra) => {
      const params = new URLSearchParams();
      if (status) params.set('status', status);
      if (brand) params.set('brand', brand);
      const qs = params.toString();
      return toContent(await api(extra).get(`/api/drafts${qs ? `?${qs}` : ''}`));
    }
  );

  server.registerTool(
    'approve_draft',
    {
      title: 'Approve + schedule a draft (human gate)',
      description:
        'HUMAN GATE: approve a pending draft and schedule the real post in one step. Only call this when the human operator has reviewed the draft and told you to approve it, never approve autonomously. Optional edits: replacement segments and/or an explicit future scheduled_for (otherwise schedule_hint is resolved: "optimal" → the org\'s best-times model, fallback +2h). Multi-segment twitter drafts publish as a thread. ACCOUNT TARGET: in an org with several connected accounts on the draft\'s platform, pass account_ids (or create the draft with account_ids); approval never guesses and the scheduler never fans out.',
      inputSchema: {
        draft_id: z.string(),
        segments: z.array(z.string().min(1)).min(1).max(24).optional(),
        scheduled_for: z.string().optional().describe('Future ISO datetime override'),
        account_ids: z
          .array(z.string())
          .optional()
          .describe(
            'Integration id(s) from list_integrations to post to. Required when the org has several connected accounts on the draft\'s platform and the draft was created without account_ids; an ambiguous approve is refused with the accounts to pick from.'
          ),
      },
    },
    async ({ draft_id, segments, scheduled_for, account_ids }, extra) =>
      toContent(
        await api(extra).post(`/api/drafts/${encodeURIComponent(draft_id)}/approve`, {
          ...(segments ? { segments } : {}),
          ...(scheduled_for ? { scheduledFor: scheduled_for } : {}),
          ...(account_ids && account_ids.length > 0 ? { accountIds: account_ids } : {}),
        })
      )
  );

  server.registerTool(
    'autoseo_set_approval_mode',
    {
      title: 'Turn blog auto-publishing on or off',
      description:
        'One switch for blog auto-publishing: set approvalMode "auto" (articles that pass the automated ' +
        'checks publish on cadence, no approval, no dashboard) or "draft" (every article waits for approval) ' +
        'on one or more sites (siteIds) or on EVERY connected site of the active org (all: true). Only ever ' +
        'touches the org this credential is bound to (check whoami first). "auto" needs a publish-capable ' +
        'token. Returns per site the stored approvalMode and effectiveApprovalMode (what the runner will ' +
        'really do; a search-recovery clamp can keep a site on draft, with the reason).',
      inputSchema: {
        approvalMode: z.enum(['draft', 'auto']).describe('"auto" = publish without approval; "draft" = approval queue'),
        siteIds: z.array(z.string()).optional().describe('Site ids from autoseo_list_sites. Omit when all is true.'),
        all: z.boolean().optional().describe('true = every connected site in the active org. Omit when siteIds is given.'),
      },
    },
    async ({ approvalMode, siteIds, all }, extra) =>
      toContent(
        await api(extra).post('/api/autoseo/approval-mode', {
          approvalMode,
          ...(siteIds && siteIds.length ? { siteIds } : {}),
          ...(all === true ? { all: true } : {}),
        })
      )
  );

  server.registerTool(
    'build_in_public_configure',
    {
      title: 'Configure the Build-in-Public automation',
      description:
        'Update the Build-in-Public automation (GitHub shipped-feature posts) without the dashboard. Two levels. ' +
        'ORG-WIDE (no `repo`): mode "AUTO" posts without approval (needs a publish-capable token), "APPROVE" keeps each draft in the approvals rail; enabled, tone, dailyLimit, postMode, digest schedule, repoFilter, branchFilter. ' +
        'PER REPO (pass `repo` = "owner/name", a repo already connected): routeTo "accounts" + accountIds (integration ids from list_integrations) or routeTo "collection" + collectionId (from build_in_public_status targets:true) picks where THAT repo posts; routeTo "none" puts the repo back on the org-wide behavior. ' +
        'Also per repo: cadence ("merge" = a draft for every change, "daily" or "weekly" = one roll-up post), approval ("APPROVE" = drafts for review, the default; "AUTO" = scheduled at the best time, needs a publish-capable token), sources (any of prs, releases, tags, pushes), ignoreBots, ignoreChores, voice (a short note on how the posts should sound), linkUrl (shortened and click-tracked), dayOfWeek and hourUtc for the roll-up, branch. ' +
        'A newly routed repo follows the workspace approval mode, with cadence weekly, sources prs + releases. Existing repos with no route keep working exactly as before. Only the fields you pass change. Returns the saved settings. Read the current state with build_in_public_status.',
      inputSchema: {
        mode: z.enum(['AUTO', 'APPROVE']).optional().describe('Org-wide. AUTO = post without approval; APPROVE = approval rail'),
        enabled: z.boolean().optional(),
        tone: z.string().optional(),
        dailyLimit: z.number().int().min(0).max(25).optional(),
        postMode: z.enum(['per-pr', 'digest']).optional(),
        digestFrequency: z.enum(['daily', 'weekly']).optional(),
        digestDayOfWeek: z.number().int().min(0).max(6).optional(),
        digestHourUtc: z.number().int().min(0).max(23).optional(),
        maxPostsPerWeek: z.number().int().min(0).max(100).optional(),
        repoFilter: z.string().nullable().optional().describe('Org-wide comma-separated repos; null = all repos'),
        branchFilter: z.string().optional(),
        repo: z.string().optional().describe('Per-repo settings: the connected repo as "owner/name". When set, the per-repo fields below apply to that repo only.'),
        routeTo: z.enum(['accounts', 'collection', 'none']).optional().describe('Per repo: where its posts go. accounts needs accountIds, collection needs collectionId, none clears the route.'),
        accountIds: z.array(z.string()).optional().describe('Per repo: integration ids (from list_integrations) when routeTo is accounts.'),
        collectionId: z.string().optional().describe('Per repo: collection id (from build_in_public_status targets:true) when routeTo is collection.'),
        cadence: z.enum(['merge', 'daily', 'weekly']).optional().describe('Per repo: merge = a draft for every change, daily or weekly = one roll-up post.'),
        approval: z.enum(['APPROVE', 'AUTO']).optional().describe('Per repo: APPROVE = drafts wait for review; AUTO = scheduled at the best time. Omit to follow the workspace mode.'),
        sources: z.array(z.enum(['prs', 'releases', 'tags', 'pushes'])).optional().describe('Per repo: what counts as news. Default prs + releases.'),
        ignoreBots: z.boolean().optional().describe('Per repo: skip changes made by bots (default true).'),
        ignoreChores: z.boolean().optional().describe('Per repo: skip chore and housekeeping changes (default true).'),
        voice: z.string().nullable().optional().describe('Per repo: a short voice or template note. null clears it.'),
        linkUrl: z.string().nullable().optional().describe('Per repo: link added to its posts, shortened and click-tracked. null clears it.'),
        dayOfWeek: z.number().int().min(0).max(6).optional().describe('Per repo: weekday of the weekly roll-up, Sunday = 0.'),
        hourUtc: z.number().int().min(0).max(23).optional().describe('Per repo: hour (UTC) of the daily or weekly roll-up.'),
        branch: z.string().nullable().optional().describe('Per repo: branch to watch; null = org default.'),
      },
    },
    async (args, extra) => {
      const a = args as Record<string, unknown>;
      if (a.repo) {
        const body: Record<string, unknown> = { repo: a.repo };
        if (a.routeTo !== undefined) body.kind = a.routeTo;
        for (const k of ['accountIds', 'collectionId', 'cadence', 'approval', 'sources', 'ignoreBots', 'ignoreChores', 'voice', 'linkUrl', 'dayOfWeek', 'hourUtc', 'branch']) {
          if (a[k] !== undefined) body[k] = a[k];
        }
        return toContent(await api(extra).patch('/api/build-in-public/repos/route', body));
      }
      const keys = ['mode', 'enabled', 'tone', 'dailyLimit', 'postMode', 'digestFrequency', 'digestDayOfWeek', 'digestHourUtc', 'maxPostsPerWeek', 'repoFilter', 'branchFilter'];
      const body: Record<string, unknown> = {};
      for (const k of keys) if (a[k] !== undefined) body[k] = a[k];
      return toContent(await api(extra).patch('/api/build-in-public/config', body));
    }
  );

  server.registerTool(
    'resolve_approval',
    {
      title: 'Approve, schedule, send or reject any approvals-rail item',
      description:
        "Act on one item from list_approvals, for ANY source, without the dashboard. Valid actions per source: posts: approve (schedules it) or reject. trends: approve (posts now), schedule (needs scheduledAt) or reject. build-in-public: approve (posts the tweet now) or reject. dms: approve (marks the DM approved), send (sends an approved DM) or reject (skips the lead). Returns the updated item. approve, schedule and send reach a live audience and need a publish-capable token. Only call approve/send when the human asked for it or has set this automation to run without approval.",
      inputSchema: {
        source: z.enum(['posts', 'trends', 'build-in-public', 'dms']),
        id: z.string().describe('Item id from list_approvals'),
        action: z.enum(['approve', 'reject', 'schedule', 'send']),
        scheduledAt: z.string().optional().describe('Future ISO datetime (trends schedule; optional override for posts approve)'),
        reason: z.string().optional().describe('Optional rejection reason (posts)'),
      },
    },
    async ({ source, id, action, scheduledAt, reason }, extra) => {
      const e = encodeURIComponent(id);
      const client = api(extra);
      const routes: Record<string, Record<string, () => ReturnType<typeof client.get>>> = {
        posts: {
          approve: () => client.post(`/api/drafts/${e}/approve`, scheduledAt ? { scheduledFor: scheduledAt } : {}),
          reject: () => client.post(`/api/drafts/${e}/reject`, reason ? { reason } : {}),
        },
        trends: {
          approve: () => client.post(`/api/trends/${e}/approve`, {}),
          schedule: () => {
            if (!scheduledAt) throw new Error('resolve_approval: trends schedule needs scheduledAt (future ISO datetime)');
            return client.post(`/api/trends/${e}/schedule`, { scheduledAt });
          },
          reject: () => client.post(`/api/trends/${e}/reject`, {}),
        },
        'build-in-public': {
          approve: () => client.post(`/api/build-in-public/events/${e}/approve`, {}),
          reject: () => client.post(`/api/build-in-public/events/${e}/reject`, {}),
        },
        dms: {
          approve: () => client.patch(`/api/warm-leads/${e}/approve`, {}),
          send: () => client.post(`/api/warm-leads/${e}/send-dm`, {}),
          reject: () => client.patch(`/api/warm-leads/${e}`, { status: 'BOUNCED' }),
        },
      };
      const run = routes[source]?.[action];
      if (!run) throw new Error(`resolve_approval: unsupported source/action ${source}/${action}`);
      return toContent(await run());
    }
  );

  server.registerTool(
    'dm_funnel_activate',
    {
      title: 'Activate or deactivate a DM funnel',
      description:
        'Switch an Instagram comment-to-DM funnel (from create_dm_funnel / list_dm_funnels) ON so matching ' +
        'comments get the private-reply DM automatically, or pass active:false to switch it off. Activation ' +
        'sends real DMs and needs a publish-capable token. On a post that has not published yet the funnel is ' +
        'armed (waitingForPublish:true) and goes live the moment the post publishes.' +
        ' The same switch works for X keyword rules (provider twitter): once on, people who DM the keyword to the X account get one DM back with the link and the line "Reply STOP to opt out"; a comment or reply on X never triggers a DM, and the X account must be reconnected once to grant DM reading.',
      inputSchema: {
        funnelId: z.string().describe('Funnel id from list_dm_funnels'),
        active: z.boolean().optional().describe('true (default) = activate; false = deactivate'),
      },
    },
    async ({ funnelId, active }, extra) =>
      toContent(
        await api(extra).post(`/api/dm-funnels/${encodeURIComponent(funnelId)}/${active === false ? 'deactivate' : 'activate'}`, {})
      )
  );

  server.registerTool(
    'reject_draft',
    {
      title: 'Reject a draft',
      description:
        'Reject a pending or approved draft so it can never be posted. Optional reason is stored for the submitting engine to read back via list_drafts.',
      inputSchema: {
        draft_id: z.string(),
        reason: z.string().optional(),
      },
    },
    async ({ draft_id, reason }, extra) =>
      toContent(
        await api(extra).post(`/api/drafts/${encodeURIComponent(draft_id)}/reject`, {
          ...(reason ? { reason } : {}),
        })
      )
  );

  server.registerTool(
    'list_approvals',
    {
      title: 'List all pending approvals (unified rail)',
      description:
        'READ-ONLY view of the unified approvals rail (TIM-97-style aggregation): returns everything currently ' +
        'awaiting human review across ALL FOUR automation sources in one call, posts (EngineDraft, the ' +
        'create_digest_drafts/create_drafts queue), trends (Weekly X Trend-Rider drafts), build-in-public ' +
        '(GitHub-shipped-feature tweet drafts) and dms (warm-lead engager DMs), normalized into a common ' +
        'shape { id, source, status, title, preview, createdAt, actions } with per-source PENDING counts. ' +
        'Optional source narrows to one queue; optional status (default PENDING) selects a different stage ' +
        '(APPROVED|POSTED|REJECTED). This tool only reads the queue, it never approves or rejects anything. ' +
        'Act on any item with resolve_approval (all four sources) or approve_draft/reject_draft (posts). ' +
        "Each item's actions array documents the exact REST endpoint (path/method) a human-" +
        'facing UI would call next for that item.',
      inputSchema: {
        source: z
          .enum(['posts', 'trends', 'build-in-public', 'dms'])
          .optional()
          .describe('Restrict results to one approval source; omit to return all four'),
        status: z
          .enum(['PENDING', 'APPROVED', 'POSTED', 'REJECTED'])
          .optional()
          .describe('Lifecycle stage to list; defaults to PENDING (needs review)'),
      },
    },
    async ({ source, status }, extra) => {
      const params = new URLSearchParams();
      if (source) params.set('source', source);
      if (status) params.set('status', status);
      const qs = params.toString();
      return toContent(await api(extra).get(`/api/drafts/approvals${qs ? `?${qs}` : ''}`));
    }
  );

  server.registerTool(
    'shorts_generate',
    {
      title: 'Generate an AI Short draft',
      description:
        'Call prompt_suggest first and base the prompt on the top result. Generate an approval-ready AI Short from an existing source and place it in the human review rail as a PENDING EngineDraft. Pro-only and allowance-capped before model/media spend. source.kind accepts "autoseo" with articlePostId, "ship-digest" with text/title/url, "trend" with draftId, "template" with slug/variables, or "raw" with title/text/url. The backend produces a grounded script JSON, a voiceover with word timings when configured, a ShortSpec for the client renderer, stores audio in Minio, and returns draftId/spec/script. It never publishes. The human must render/approve later via the dashboard or attach-render flow.' +
        ' Pass format "tutorial" for the faceless step-by-step tutorial (hook text in frame 1, numbered steps, word-by-word pop captions, and a comment-keyword end card such as Comment POST), or "faceless_quote" for short original lines over a background. keyword threads one search keyword through the on-screen text, the script and the caption. screens attaches your own screenshots (publicUrl from finalize_media_upload) to the first steps, each with an optional zoomTo rect in 0..1 image coordinates.',
      inputSchema: {
        source: z
          .record(z.any())
          .describe('Short source object, e.g. {kind:"raw",title:"...",text:"..."} or {kind:"autoseo",articlePostId:"..."}'),
        platforms: z.array(z.enum(['tiktok', 'instagram', 'youtube'])).optional(),
        brand: z.string().optional().describe('Optional brand/niche attribution tag for per-play rollups'),
        scheduleHint: z.string().optional().describe('Optional "optimal" or future ISO datetime hint'),
        format: z
          .enum(['standard', 'tutorial', 'faceless_quote'])
          .optional()
          .describe('Script format. Defaults to standard.'),
        keyword: z.string().optional().describe('Optional search keyword shown on screen, spoken, and placed in the caption'),
        commentKeyword: z.string().optional().describe('Tutorial CTA word viewers comment, e.g. POST. Defaults to POST'),
        screens: z
          .array(
            z.object({
              url: z.string().describe('Hosted image URL (PNG/JPEG)'),
              zoomTo: z
                .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
                .optional()
                .describe('Region to zoom into, normalized 0..1'),
            })
          )
          .max(5)
          .optional()
          .describe('Up to 5 of your own screenshots for the first steps, in order'),
      },
    },
    async ({ source, platforms, brand, scheduleHint, format, keyword, commentKeyword, screens }, extra) =>
      toContent(
        await api(extra).post('/api/shorts/generate', {
          source,
          platforms,
          brand,
          scheduleHint,
          format,
          keyword,
          commentKeyword,
          screens,
        })
      )
  );

  server.registerTool(
    'generate_short_video',
    {
      title: 'Generate a finished AI short video',
      description:
        'Call prompt_suggest first and base the prompt on the top result. Generate a FINISHED, PUBLISHABLE vertical (9:16) short video with an AI video model (three engines: loop, realism, fast) and get back a hosted mp4 publicUrl. The provider clip becomes a muted ShortSpec scene. The server adds the configured voiceover, burns word-timed karaoke captions, and returns the ffmpeg-assembled result. Pass video.publicUrl into schedule_post mediaUrls (tiktok/instagram/youtube). Always disclose the generated visual as AI-generated when you post it.\n\n' +
        'Pick a genre, each one exists because of ONE retention mechanic:\n' +
        '- "asmr_loop": a hyper-tactile satisfying clip cut as a looping clip (last frame === first frame), which gets rewatched 3-5x per viewer. REQUIRES imageUrl (the start frame it loops back to) and the loop engine. Single unbroken shot, no cuts.\n' +
        '- "what_if": an absurd premise filmed as a dead-serious documentary. The tension between the two IS the hook. The realism engine by default (2 credits); the fast engine is the cheap explicit override.\n' +
        '- "pov_historical": first-person POV of a historical/disaster moment. Stakes plus a TIMER in the first line ("you have 10 minutes"). Photorealism is the hook.\n' +
        '- "character_series": a recurring character held visually identical across episodes. Pass referenceImageUrls (up to 3) of the character, that is what stops them drifting, and consistency is the entire moat of this format.\n\n' +
        'Reference/start images are ordinary hosted media: upload them with prepare_media_upload -> PUT -> finalize_media_upload and pass the returned publicUrl(s). You do not write the model prompt: give a `concept` (one line) plus any genre fields and the server builds the shot/camera/lighting/pacing prompt. Provider is chosen per genre; override with provider only if you know why. Weighted credits follow the subscription billing period (calendar fallback): the fast engine costs 1, the realism engine costs 2, the loop engine costs 2 on the default tier or 5 if the deployment uses the Standard tier; Pro gets 6, Growth 12, trials 2, and Free/Starter 0. Requests that exceed the allowance 429. ' +
        WRITING_STYLE_GUIDELINE,
      inputSchema: {
        genre: z
          .enum(['asmr_loop', 'what_if', 'pov_historical', 'character_series'])
          .describe("Which proven format to shoot; each has its own retention mechanic."),
        concept: z.string().min(1).max(1000).describe('The idea in one line.'),
        voiceoverText: z
          .string()
          .min(1)
          .max(1000)
          .optional()
          .describe('Optional exact narration. Defaults to the genre premise/timer/episode line, then concept.'),
        prompt: z.string().optional().describe('Escape hatch: send this to the model verbatim instead of the built prompt.'),
        durationSeconds: z.number().optional().describe('The loop engine accepts 4|6|8 (snapped); the realism engine snaps to 5|10; the fast engine 1 to 15. Default 8.'),
        imageUrl: z.string().optional().describe('Start frame. REQUIRED for asmr_loop, the loop pins the last frame back to it.'),
        referenceImageUrls: z
          .array(z.string())
          .max(3)
          .optional()
          .describe('Up to 3 hosted character/product images (prepare_media_upload). Holds character_series consistent.'),
        provider: z.enum(['loop', 'realism', 'fast', 'veo', 'grok', 'kling']).optional().describe('Override per-genre routing with loop, realism or fast. The loop engine is required for looping clips; the realism engine is the default for what_if/pov_historical; the fast engine is a cheap explicit-override option.'),
        refine: z.boolean().optional().describe('Run the LLM critique pass over the built prompt. Default true.'),
        subject: z.string().optional(),
        setting: z.string().optional(),
        material: z.string().optional().describe('asmr_loop: the material doing the satisfying thing.'),
        soundDesign: z.string().optional().describe('asmr_loop: the sound it makes.'),
        premise: z.string().optional().describe('what_if: the absurd premise, stated flatly.'),
        era: z.string().optional().describe('pov_historical: the dated moment and place.'),
        timerLine: z.string().optional().describe('pov_historical: the stakes + countdown for the first line.'),
        characterName: z.string().optional().describe('character_series: the recurring character.'),
        characterDescription: z
          .string()
          .optional()
          .describe('character_series: fixed appearance. Reuse the SAME wording every episode.'),
        episodeBeat: z.string().optional().describe('character_series: what happens in this episode.'),
        extraDirection: z.string().optional().describe('Extra art direction, appended verbatim.'),
      },
    },
    async (
      {
        genre,
        concept,
        voiceoverText,
        prompt,
        durationSeconds,
        imageUrl,
        referenceImageUrls,
        provider,
        refine,
        subject,
        setting,
        material,
        soundDesign,
        premise,
        era,
        timerLine,
        characterName,
        characterDescription,
        episodeBeat,
        extraDirection,
      },
      extra
    ) =>
      toContent(
        await api(extra).post('/api/shorts/generate-video', {
          genre,
          concept,
          voiceoverText,
          prompt,
          durationSeconds,
          imageUrl,
          referenceImageUrls,
          provider,
          refine,
          subject,
          setting,
          material,
          soundDesign,
          premise,
          era,
          timerLine,
          characterName,
          characterDescription,
          episodeBeat,
          extraDirection,
        })
      )
  );

  server.registerTool(
    'shorts_status',
    {
      title: 'AI Short draft status',
      description:
        'Read the status of one generated AI Short draft by draftId. Returns the EngineDraft status, postId when scheduled, requested platforms, generated script, ShortSpec, and render attachment metadata if the browser/client has rendered and attached the MP4. Read-only and org-scoped.',
      inputSchema: {
        draftId: z.string().describe('Short EngineDraft id returned by shorts_generate'),
      },
    },
    async ({ draftId }, extra) =>
      toContent(await api(extra).get(`/api/shorts/${encodeURIComponent(draftId)}/status`))
  );

  server.registerTool(
    'publish_thread',
    {
      title: 'Publish an X/Twitter thread',
      description:
        'Publish or schedule an X/Twitter thread in one call. segments[0] is the anchor tweet; segments 2..N (max 24, each ≤280 chars) publish as chained replies. schedule_at: future ISO datetime; omit to go out on the next scheduler tick (~1 min). Convenience wrapper over schedule_post + thread. Follow with get_post to confirm platform post ids after publish. ' +
        WRITING_STYLE_GUIDELINE,
      inputSchema: {
        segments: z.array(z.string().min(1).max(280)).min(1).max(24),
        schedule_at: z
          .string()
          .regex(/\d{2}:\d{2}.*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i, TZ_MESSAGE)
          .optional()
          .describe('Future ISO 8601 datetime with Z or an offset such as +02:00; omit for next tick'),
        brand: z
          .string()
          .max(60)
          .optional()
          .describe(
            'Brand/niche attribution tag for per-play engagement rollups (auto-registers). NOT the AI BrandVoice writing-style profile'
          ),
      },
    },
    async ({ segments, schedule_at, brand }, extra) =>
      toContent(
        await api(extra).post('/api/posts', {
          content: segments[0],
          thread: segments.slice(1),
          platforms: ['twitter'],
          scheduledAt: schedule_at ?? new Date(Date.now() + 60_000).toISOString(),
          brand,
        })
      )
  );

  server.registerTool(
    'list_brands',
    {
      title: 'List brand/niche profiles',
      description:
        'List the org\'s brand/niche profiles with post counts. A "brand" attributes posts to a play (e.g. "emplaw-watchdog" vs "tm-monitor") so engagement rolls up per play. Brands auto-register the first time a brand tag is used on schedule_post, publish_thread or create_digest_drafts, no explicit create step. TERMINOLOGY: this "brand" is a per-post niche/play tag, unrelated to BrandVoice (the org\'s single AI writing-style profile derived from recent posts, used to guide AI content generation), an org has many brands but one BrandVoice.',
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/brands'))
  );

  server.registerTool(
    'get_engagement_by_tag',
    {
      title: 'Per-brand engagement rollup',
      description:
        'Per-brand engagement rollup: totals (likes, comments, shares, saves, views, impressions, reach, clicks) and average engagement rate across all posts tagged with the given brand/niche slug. Feeds per-play KPI dashboards. Use list_brands to discover valid slugs.',
      inputSchema: {
        brand: z.string().describe('Brand slug from list_brands'),
      },
    },
    async ({ brand }, extra) =>
      toContent(await api(extra).get(`/api/brands/${encodeURIComponent(brand)}/engagement`))
  );

  server.registerTool(
    'get_post_metrics',
    {
      title: 'Per-post engagement metrics',
      description:
        'Per-post engagement metrics (impressions, likes, comments/replies, shares, saves, views, clicks, engagementRate) for one or more post ids, one row per account: a post sent to two accounts of one network returns two rows for that network, each with postTargetId, integrationId, accountName, platformPostId and url. Metrics arrive via a periodic platform sync, so very recent posts may be empty until the next cycle. Use get_engagement_summary for the org-wide aggregate. An Instagram trial reel also carries trial: the flag "trial, not graduated" (as recorded at post time; Instagram reports no graduation status) and the 48 hour numbers per account.',
      inputSchema: {
        post_ids: z.array(z.string()).min(1).max(20).describe('TimeToPost post ids'),
      },
    },
    async ({ post_ids }, extra) => {
      const client = api(extra);
      const results = await Promise.all(
        post_ids.map(async (id) => {
          const r = await client.get(`/api/analytics/metrics/${encodeURIComponent(id)}`);
          return { post_id: id, ok: r.ok, ...(typeof r.data === 'object' ? r.data : { data: r.data }) };
        })
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ results }, null, 2) }],
        isError: false,
      };
    }
  );

  // --- Build-in-Public GitHub connect ------------------------------------

  server.registerTool(
    'build_in_public_connect_link',
    {
      title: 'Build-in-Public: GitHub authorize link',
      description:
        'Generate a "click to authorize GitHub" link for Build-in-Public Autopilot (Pro feature: ' +
        'merged PRs / pushes on a watched branch become shipped-feature post drafts the user ' +
        'approves before anything publishes). SIDE-EFFECT-FREE: this tool only mints a short-lived ' +
        'signed authorization URL, it never connects, changes or activates anything, and the ' +
        'agent must NOT treat it as having connected a repo. Returns { authUrl, expiresAt, ' +
        'instructions }: relay authUrl to the human ("authorize here: <url>") and tell them the ' +
        'link expires (~10 minutes; call this tool again for a fresh one). The connection only ' +
        'comes into existence after the USER opens the link, authorizes TimeToPost on GitHub, and ' +
        'then picks the repository + watched branch + mode (draft approval is the default) in the ' +
        'TimeToPost dashboard, which also registers the repo webhook. Check the outcome later with ' +
        'build_in_public_status. Errors: 403 = the org is not on Pro (relay the upgrade message); ' +
        '503 = the server has no GitHub OAuth app configured (GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET).',
      inputSchema: {},
    },
    async (_args, extra) =>
      toContent(await api(extra).get('/api/build-in-public/github/connect-link'))
  );

  server.registerTool(
    'build_in_public_status',
    {
      title: 'Build-in-Public: connection status',
      description:
        "READ-ONLY status of the org's Build-in-Public GitHub connection. Returns { configured " +
        '(server has a GitHub OAuth app), connected (user completed the authorize flow), ' +        'githubLogin, connectedAt, mode (AUTO = posts go out on their own, the default for new workspaces; a draft with no clear ' +
        'account, a repeat or a broken link waits for approval. APPROVE = a human approves every draft), enabled, dailyLimit, postMode ("per-pr" or "digest"), ' +
        'digestFrequency, digestDayOfWeek, digestHourUtc, maxPostsPerWeek, nextDigestAt, ' +
        'lastDigestAt, pendingDigestCount, defaultBranch, repos: [{ fullName, branch, webhookRegistered, ' +
        'isWebhookActive, lastWebhookAt, route: { routed, kind ("accounts" | "collection" | null), targets ' +
        '[{ id, platform, name }], collectionName, cadence, approval, sources, ignoreBots, ignoreChores, ' +
        'voice, linkUrl, nextPostAt, lastPostAt, pendingChanges, lastDraft } }], lastDraft (the most recent ' +
        'GitHub-event draft) }. A repo with route.routed false still follows the org-wide settings. ' +
        'Pass targets:true to also get the accounts and collections a repo can be routed to ' +
        '({ accounts: [{ id, platform, name, collectionId }], collections: [{ id, name, accountCount }] }). ' +
        'Pass previewRepo ("owner/name") to get a sample post written for that repo\'s route ' +
        '({ preview: { basedOn, drafts: [{ platform, accounts, text }] } }, or { preview: { error } } for a repo with no destination); nothing is saved or posted. ' +
        'Never mutates anything. Drafts awaiting review also appear in list_approvals.',
      inputSchema: {
        targets: z.boolean().optional().describe('Also return the accounts and collections a repo can post to.'),
        previewRepo: z.string().optional().describe('A connected repo ("owner/name") to write a sample post for. Saves nothing.'),
      },
    },
    async (args, extra) => {
      const status = await api(extra).get('/api/build-in-public/github/status');
      if (!status.ok) return toContent(status);
      const out: Record<string, unknown> = { ...(status.data as Record<string, unknown>) };
      if (args.targets) out.targets = (await api(extra).get('/api/build-in-public/targets')).data;
      if (args.previewRepo) {
        const prev = await api(extra).post('/api/build-in-public/repos/preview', { repo: args.previewRepo });
        out.preview = prev.ok ? (prev.data as { preview?: unknown }).preview ?? null : prev.data;
      }
      return toContent({ ...status, data: out });
    }
  );

  // --- AutoSEO (AUTOSEO-14 / TIM-97) ------------------------------------
  // AI-first any-blog flow: autoseo_connect_site → autoseo_integration_kit
  // (the calling AI installs the receiving endpoint) → autoseo_verify_site
  // → autoseo_configure → autoseo_propose_topics → autoseo_generate_post.

  server.registerTool(
    'autoseo_connect_site',
    {
      title: 'Connect a site to AutoSEO (start here)',
      description:
        "START HERE for AutoSEO on a new site. Connects ONE of four connector kinds (least intrusive first) and returns { id, kind, publicToken, capabilities } (plus hostedUrl for \"hosted\"). Pick the kind: \"hosted\" is the ZERO-SETUP DEFAULT and needs only name; TimeToPost hosts and server-renders the blog (JSON-LD, sitemap, robots AI-crawler allow-list), nothing to install, works for ANY site, pick it when unsure. \"wp_rest\" connects WordPress over its REST API (no plugin); connect runs the real capability probe, so a bad credential fails here with the exact reason. \"git_pr\" commits Markdown/MDX articles to a GitHub repo for the user's own CI to deploy (a pull request per article by default); connect verifies write access and auto-detects the site generator, returned as capabilities.detected (confirm contentDir with the user if ssg is \"unknown\"). \"webhook\" is the most-control path for any stack: TimeToPost POSTs HMAC-signed payloads to your endpoint; then call autoseo_integration_kit, install the /autoseo-publish endpoint in the user's codebase, and confirm with autoseo_verify_site. Required fields per kind are on the matching inputs. After ANY kind: autoseo_configure, then autoseo_propose_topics or autoseo_generate_post. capabilities refreshes on every autoseo_verify_site; publicToken is only needed for autoseo_integration_kit renderMode \"ssr-hosted\" (set as AUTOSEO_PUBLIC_TOKEN).",
      inputSchema: {
        kind: z
          .enum(['hosted', 'webhook', 'wp_rest', 'git_pr'])
          .describe(
            'Connector kind: "hosted" (zero-setup default, only name needed, we host the blog), ' +
              '"wp_rest" (WordPress REST, url + username + appPassword), "git_pr" (GitHub repo, ' +
              'token + repo, optional branch/contentDir/mode), "webhook" (signed receiving endpoint, ' +
              'endpointUrl + optional signingSecret)'
          ),
        name: z.string().min(1).describe('Human-readable label for this site, shown in the dashboard'),
        endpointUrl: z
          .string()
          .url()
          .optional()
          .describe(
            'Required for kind "webhook": the URL TimeToPost will POST signed articles to (e.g. https://example.com/autoseo-publish)'
          ),
        signingSecret: z
          .string()
          .optional()
          .describe('webhook: HMAC secret used to sign payloads; omit to let the backend generate one'),
        url: z
          .string()
          .optional()
          .describe('Required for kind "wp_rest": the WordPress site URL (a bare domain is fine)'),
        username: z
          .string()
          .optional()
          .describe('Required for kind "wp_rest": the WP username the Application Password belongs to'),
        appPassword: z
          .string()
          .optional()
          .describe('Required for kind "wp_rest": a WordPress Application Password (WP Admin → Users → Profile → Application Passwords)'),
        token: z
          .string()
          .optional()
          .describe('Required for kind "git_pr": a GitHub fine-grained PAT or App installation token with contents:write on the repo'),
        repo: z
          .string()
          .optional()
          .describe('Required for kind "git_pr": the repository as "owner/name" (a github.com URL also works)'),
        branch: z
          .string()
          .optional()
          .describe('git_pr: base branch for commits/PRs; omit to use the repo\'s default branch'),
        contentDir: z
          .string()
          .optional()
          .describe('git_pr: directory article files land in; omit to auto-detect from the repo (e.g. content/blog, _posts)'),
        mode: z
          .enum(['pr', 'direct'])
          .optional()
          .describe('git_pr: "pr" (default) opens a pull request per article, a git-native approval gate; "direct" commits straight to the branch'),
      },
    },
    async (
      { kind, name, endpointUrl, signingSecret, url, username, appPassword, token, repo, branch, contentDir, mode },
      extra
    ) =>
      toContent(
        await api(extra).post('/api/autoseo/targets/connect', {
          kind,
          name,
          endpointUrl,
          signingSecret,
          url,
          username,
          appPassword,
          token,
          repo,
          branch,
          contentDir,
          mode,
        })
      )
  );

  server.registerTool(
    'autoseo_integration_kit',
    {
      title: 'Get the AI-integration kit (AI installs it)',
      description:
        'The "AI installs it" tool, installs a FULLY WORKING, appears-live blog end-to-end. Fetch the ' +
        'AutoSEO integration kit: the receiving-endpoint contract (request/response shape and the HMAC ' +
        'signature-verification algorithm), ready-to-adapt code template(s) for the given stack, and ' +
        'plain-English install instructions. Call this right after autoseo_connect_site with kind ' +
        '"webhook": read the returned files, adapt them to the user\'s real codebase (their framework, ' +
        'language and folder conventions), write them yourself, and tell the user to deploy. Pass ' +
        'renderMode to control whether the blog appears LIVE or needs a rebuild: "ssr-db" (default, ' +
        'recommended) writes to the site\'s own database and SSR-renders from it on every request, new ' +
        'posts appear immediately, no rebuild; "ssr-hosted" is the fastest install (zero database, the ' +
        'article stays hosted at TimeToPost and the site only adds an SSR route that fetches it live); ' +
        '"static-mdx" is the legacy MDX-file mode. NOT live, only appears after the site\'s next ' +
        'build/deploy, prefer one of the other two unless the site already has an MDX pipeline. Pass ' +
        'stack (e.g. "nextjs", "express", "rails", "django", "php", "static") when you know the target ' +
        "site's framework to get a matching template (Next.js/Express get full write + SSR render " +
        'templates for ssr-db/ssr-hosted); omit it for the generic HTTP contract plus a Node/Express ' +
        'reference implementation and stack-agnostic SSR guidance. Not needed for kind "wp_rest" sites, ' +
        'those have nothing to install. Follow up with autoseo_verify_site once deployed.',
      inputSchema: {
        kind: z
          .enum(['webhook', 'wp_rest'])
          .optional()
          .describe('Connector kind to fetch the kit for; defaults to "webhook"'),
        stack: z
          .string()
          .optional()
          .describe('Target framework/language hint, e.g. "nextjs", "express", "rails", "django", "php", "static"'),
        renderMode: z
          .enum(['ssr-db', 'ssr-hosted', 'static-mdx'])
          .optional()
          .describe(
            '"ssr-db" (default, recommended): SSR from the site\'s own DB, appears live. "ssr-hosted": ' +
              'zero DB, fastest install, appears live by fetching from TimeToPost\'s public read API. ' +
              '"static-mdx": legacy, writes an MDX file. NOT live until the next rebuild/deploy.'
          ),
        siteId: z
          .string()
          .optional()
          .describe('Site id. When set, snippet links and routes use that site\'s blog base path instead of /blog.'),
      },
    },
    async ({ kind, stack, renderMode, siteId }, extra) => {
      const params = new URLSearchParams();
      if (kind) params.set('kind', kind);
      if (stack) params.set('stack', stack);
      if (renderMode) params.set('renderMode', renderMode);
      if (siteId) params.set('siteId', siteId);
      const qs = params.toString();
      return toContent(await api(extra).get(`/api/autoseo/integration-kit${qs ? `?${qs}` : ''}`));
    }
  );

  server.registerTool(
    'autoseo_verify_site',
    {
      title: 'Verify a connected site',
      description:
        'Re-run the capability probe for a connected site (must belong to the active org). Call this ' +
        'after the AI has installed and deployed the /autoseo-publish endpoint from ' +
        'autoseo_integration_kit, to confirm it responds correctly to a signed test request before ' +
        'calling autoseo_configure or autoseo_generate_post, generating content against an unverified ' +
        'endpoint will fail at publish time. It also verifies wp_rest and git_pr connections. For webhook ' +
        'sites, a 404 or 405 usually means the endpoint is not deployed yet; re-call after deploying. Also ' +
        'useful to re-check a site after the user rotates its signing secret or migrates infrastructure. ' +
        'Returns the refreshed capabilities map.',
      inputSchema: {
        id: z.string().describe('Site/target id from autoseo_connect_site or autoseo_list_sites'),
      },
    },
    async ({ id }, extra) =>
      toContent(await api(extra).post(`/api/autoseo/targets/${encodeURIComponent(id)}/verify`))
  );

  server.registerTool(
    'autoseo_list_sites',
    {
      title: 'List connected AutoSEO sites',
      description:
        'List the sites/targets connected to AutoSEO for the active org: id, kind (webhook|wp_rest), ' +
        'name, capabilities and connection health. Use this to find a siteId for autoseo_configure, ' +
        "autoseo_propose_topics or autoseo_generate_post, or to check a site's status before " +
        'troubleshooting a failed publish.',
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/autoseo/targets'))
  );

  server.registerTool(
    'autoseo_configure',
    {
      title: 'Configure the AutoSEO engine for a site',
      description:
        'Set the standing AutoSEO configuration for a connected site: approved topics/content pillars, ' +
        'publish cadence, backlink targets to weave into generated posts as outbound links, an image ' +
        'style for generated art, the approval mode, and the blog->social repurpose setting. approvalMode ' +
        '"draft" routes every generated post into the pending-approval queue; "auto" (the default on a first setup with a publish-capable token) publishes ' +
        'every article that passes the automated checks on cadence with no human click (needs a publish-capable ' +
        'token; a draft-only token gets 403). The response echoes `effective.approvalMode` (what the runner ' +
        'will really do) and a `notice` if a clamp overrode the request. To flip many sites at once use ' +
        'autoseo_set_approval_mode. socialRepurpose: when a blog post on this site publishes, auto-draft ' +
        'social announcements (twitter/linkedin) that wait for approval unless autoPublish is true with pinned ' +
        'accountIds (autoPublish true also needs a publish-capable token). It is OFF BY DEFAULT: pass { enabled: true } only when the user has ' +
        'explicitly asked for blog posts to generate social announcements, optionally narrowing platforms ' +
        'to just one (default both once enabled). publicBaseUrl is the reader-facing article base ' +
        '(e.g. "https://imperio-app.com/blog") for ANY connector, canonical URL and JSON-LD use it, and ' +
        'git_pr social announcements need it so they never link a GitHub PR. Webhook write endpoints ' +
        '(/autoseo-publish) must never be used as publicBaseUrl. publisherName/publisherUrl/authorName/' +
        '(/autoseo-publish) must never be used as publicBaseUrl. blogBasePath is where articles live: a ' +
        'path such as /blog or /resources/guides, or a full https URL such as https://blog.example.com. ' +
        'Omit it to leave the current value; pass null or "" to use the default /blog. ' +
        'publisherName/publisherUrl/authorName/' +
        'authorType set JSON-LD identity (default: workspace name as Organization). Call this after autoseo_verify_site confirms the site is ' +
        'live, and ideally after autoseo_propose_topics so topics/pillars reflect an approved plan rather ' +
        'than a guess.',
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
        topics: z
          .array(z.string())
          .optional()
          .describe('Approved question-shaped topics to generate posts from'),
        pillars: z
          .array(z.string())
          .optional()
          .describe('Broader content pillars/categories the site should cover'),
        cadence: z
          .enum(['weekly', '2x_week', '3x_week'])
          .optional()
          .describe('Publish cadence; capped at 3x/week, a volume spike on a quiet domain is itself a spam signal'),
        backlinkTargets: z
          .array(
            z.object({
              url: z.string().url().describe('Backlink URL'),
              relevance: z.string().optional().describe('Why this target is relevant to the site'),
            })
          )
          .optional()
          .describe('URLs plus optional relevance notes to weave in as outbound backlinks from generated posts'),
        imageStyle: z
          .string()
          .optional()
          .describe('Style guidance for generated post images, e.g. "minimal flat illustration"'),
        approvalMode: z
          .enum(['draft', 'auto'])
          .optional()
          .describe('"draft" (default) queues articles for approval; "auto" publishes articles that pass the automated checks with no approval (publish-capable token required)'),
        editorialReview: z
          .object({
            enabled: z
              .boolean()
              .describe('Legacy compatibility field. Mandatory when editorialReview is supplied; accepted safely but ignored.'),
            verifiedFacts: z
              .array(
                z.object({
                  claim: z.string().min(1).describe('Claim verified by editorial review'),
                  sourceUrl: z.string().url().describe('Source URL supporting the claim'),
                  jurisdiction: z.string().optional().describe('Jurisdiction in which the fact applies'),
                  validAsOf: z.string().optional().describe('Date or timestamp as of which the fact was verified'),
                  notes: z.string().optional().describe('Optional verification notes'),
                })
              )
              .max(20)
              .optional()
              .describe('Up to 20 verified facts available to article generation and review'),
          })
          .optional()
          .describe('Optional editorial review configuration and verified factual sources.'),
        socialRepurpose: z
          .object({
            enabled: z
              .boolean()
              .optional()
              .describe(
                'OFF BY DEFAULT (opt-in). Set true only when the user explicitly wants blog posts to ' +
                  'auto-draft social announcements for their approval; set false to turn it back off.'
              ),
            platforms: z
              .array(z.enum(['twitter', 'linkedin']))
              .optional()
              .describe('Which platforms to auto-draft announcements for once enabled; default both ["twitter", "linkedin"]'),
          })
          .optional()
          .describe(
            'Blog->social repurpose setting: whenever an article on this site publishes, auto-draft ' +
              'social announcements (still human-approved, never auto-posted) to the given platforms. ' +
              'Defaults to off/disabled when never set, omit entirely to leave the current setting unchanged.'
          ),
        questionMining: z
          .object({
            enabled: z.boolean().optional().describe('Default false. Set true only when the user wants weekly question mining.'),
            autoAppend: z.number().int().min(1).max(5).optional().describe('New questions appended per run (default 3, max 5).'),
            country: z.string().optional().describe('Two-letter market for search data (default us).'),
            language: z.string().optional().describe('Search language code (default en).'),
          })
          .optional()
          .describe(
            "Opt-in question mining for this site. When enabled, at most once a week the engine pulls the real questions people ask (Google People Also Ask, related searches, public forum threads, and this site's own Search Console queries), checks measured volume, drops anything the site already covers, and appends the top autoAppend new questions to the topic list. Articles still follow the site approval mode; paused sites are skipped. OFF BY DEFAULT. Omit to leave the current setting unchanged."
          ),
        factCheck: z
          .object({
            requireFirstParty: z.boolean().optional().describe('Default true. false = do not hold topics lacking first-party material.'),
            minPrimarySources: z.number().int().min(0).max(10).optional().describe('Default 2. Distinct external source origins the reviewer must have fetched; lower it (e.g. 1) for niches with few authoritative sources.'),
            groundingFallback: z.boolean().optional().describe('Default true. When no first-party or site material matches a topic, write it from verified external sources. false = hold such topics instead (reason shown on the site).'),
          })
          .optional()
          .describe(
            'Fact-check and originality gate. requireFirstParty (default true) grounds each topic in first-party material from the owner, same-origin reference pages, or passages harvested automatically from the pages of the site itself; when none match, groundingFallback (default true) writes the topic from verified external sources (at least minPrimarySources of them) instead of skipping it. requireFirstParty=false turns the gate off (the other editorial checks still apply). Any hold is reported as lastGenerationHold on autoseo_list_sites.'
          ),
        publicBaseUrl: z
          .string()
          .url()
          .optional()
          .describe(
            'Reader-facing article base URL (e.g. "https://imperio-app.com/blog") for canonical + JSON-LD ' +
              'on every connector, and for git_pr social-repurpose links. Never the webhook write URL.'
          ),
        blogBasePath: z
          .string()
          .nullable()
          .optional()
          .describe(
            'Where articles live. A path like /blog or /resources/guides, or a full URL like https://blog.example.com. Null or empty uses /blog. Omit to leave unchanged.'
          ),
        publisherName: z
          .string()
          .optional()
          .describe('JSON-LD publisher.name (Organization). Defaults to the workspace name.'),
        publisherUrl: z
          .string()
          .url()
          .optional()
          .describe('JSON-LD publisher.url, e.g. "https://imperio-app.com".'),
        authorName: z
          .string()
          .optional()
          .describe('JSON-LD author.name. Defaults to publisherName.'),
        authorType: z
          .enum(['Person', 'Organization'])
          .optional()
          .describe('JSON-LD author @type. Default Organization (brand-as-author).'),
        pausedUntil: z
          .string()
          .nullable()
          .optional()
          .describe(
            'Do not generate or publish AutoSEO articles for this site before this ISO date/datetime ' +
              '(e.g. "2027-01-05"). Pass null to clear. While paused, generate calls return 409 site_paused. ' +
              'Always send pauseReason with it.'
          ),
        pauseReason: z
          .string()
          .max(300)
          .nullable()
          .optional()
          .describe('Why the site is paused, in plain words. Shown to the operator in the daily AutoSEO check.'),
      },
    },
    async (
      { siteId, topics, pillars, cadence, backlinkTargets, imageStyle, approvalMode, editorialReview, socialRepurpose, questionMining, factCheck, publicBaseUrl, blogBasePath, publisherName, publisherUrl, authorName, authorType, pausedUntil, pauseReason },
      extra
    ) => {
      return toContent(
        await api(extra).post('/api/autoseo/config', {
          siteId,
          topics,
          pillars,
          cadence,
          backlinkTargets,
          imageStyle,
          approvalMode,
          editorialReview,
          socialRepurpose,
          questionMining,
          factCheck,
          publicBaseUrl,
          blogBasePath,
          publisherName,
          publisherUrl,
          authorName,
          authorType,
          pausedUntil,
          pauseReason,
        })
      );
    }
  );

  server.registerTool(
    'autoseo_auto_configure',
    {
      title: 'One-click AutoSEO onboarding (auto-configure)',
      description:
        'ONE-CLICK AutoSEO onboarding, "auto do the thing". For a connected site (siteId from ' +
        'autoseo_connect_site / autoseo_list_sites), this single call replaces the manual ' +
        'autoseo_propose_topics → autoseo_configure sequence: it (a) runs the topic-proposal engine to ' +
        'derive question-shaped topics/pillars for the site, (b) saves them into the site config with ' +        'defaults for anything the user has not already set, weekly cadence, "illustration" ' +
        'image style, and approvalMode ("auto" on a first setup with a publish-capable token, so articles ' +
        'that pass the automated checks publish on their own; "draft" otherwise), and (c) if generateFirst is true, also queues the first ' +
        'article on the top proposed topic as a PENDING draft awaiting human approval (counts against ' +
        'the plan\'s monthly article quota; omit it to configure without generating). Existing ' +
        'deliberate settings are preserved: user-typed pillars stay first with proposed topics appended ' +
        '(deduped), and an existing cadence/imageStyle/approvalMode is never overwritten. Returns ' +
        '{ config, proposedTopics (question + rationale, relay these to the user), firstPost? ' +
        '({ status: "queued", draftId } on success, approve it with approve_draft after the human ' +
        'reviews it) }. Prefer this right after autoseo_connect_site when the user just wants it set ' +
        'up; use autoseo_propose_topics + autoseo_configure instead when they want to hand-pick topics.',
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
        generateFirst: z
          .boolean()
          .optional()
          .describe(
            'Also queue the first article (top proposed topic) as a pending draft behind the human approval gate. Uses one article of the monthly quota.'
          ),
      },
    },
    async ({ siteId, generateFirst }, extra) =>
      toContent(
        await api(extra).post(`/api/autoseo/targets/${encodeURIComponent(siteId)}/auto-configure`, {
          generateFirst,
        })
      )
  );

  server.registerTool(
    'autoseo_propose_topics',
    {
      title: 'Propose topics for a site',
      description:
        'Use the connected site name and configured pillars to brainstorm AI-estimated, question-shaped topics ' +
        'with rationale (search intent and AI-citation angle). This does NOT crawl the site or inspect existing ' +
        'pages. Questions already mined for the site (autoseo_mine_questions) come first, labelled with ' +
        'their source and measured volume; the rest are AI-estimated, not measured search data. Call after ' +
        'autoseo_connect_site and autoseo_verify_site, and before autoseo_configure, so the user ' +
        'approves a concrete topic list instead of a blind cadence. Relay the returned proposals to the ' +
        "user for approval, then pass the approved subset into autoseo_configure's topics.",
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
      },
    },
    async ({ siteId }, extra) =>
      toContent(await api(extra).post('/api/autoseo/propose-topics', { siteId }))
  );

  server.registerTool(
    'autoseo_mine_questions',
    {
      title: 'Mine real questions for a site',
      description:
        'Mine the REAL questions people ask for a connected site and rank them. Sources: Google People Also Ask ' +
        'boxes, related searches, public forum threads (reddit, quora, stack exchange and community forums, with ' +
        'the thread url as evidence) and, when Search Console is connected, queries the site already appears for ' +
        'but ranks beyond position 8 on with no article. Each question is checked for measured monthly volume and ' +
        'difficulty, near-duplicates are merged, anything the site already covers is dropped, and the list is ' +
        'ranked by volume x (1 - difficulty) with a bonus for Search Console and forum demand. Results are saved ' +
        'as a keyword set (usable with keyword_add_to_plan). Pass addToPlan to append the top N new questions to ' +
        'the site topic list; articles still go through the normal approval gate. Paid provider calls are capped ' +
        '(a few seed queries per run, one volume lookup) and a site can be mined once an hour. Prefer this over ' +
        'autoseo_propose_topics when you want measured demand rather than an estimate.',
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
        seeds: z.array(z.string()).max(10).optional().describe("Optional seed queries to expand. Default: the site's own topics."),
        country: z.string().optional().describe('Two-letter market for search data, default us.'),
        language: z.string().optional().describe('Search language code, default en.'),
        addToPlan: z
          .number()
          .int()
          .min(0)
          .max(10)
          .optional()
          .describe('Append the top N new questions to the site topic list. 0 or omitted = review only.'),
      },
    },
    async ({ siteId, seeds, country, language, addToPlan }, extra) =>
      toContent(await api(extra).post('/api/autoseo/mine-questions', { siteId, seeds, country, language, addToPlan }))
  );

  server.registerTool(
    'autoseo_rising_phrases',
    {
      title: 'Rising search phrases for a site',
      description:
        'List search phrases in a connected site\'s niche that are new or growing fast while the results are still open, so the site can '+
      'publish before larger sites arrive. Each phrase has a 0-100 score from growth, measured volume, how weak the results are and fit with the site, '+
      'plus its sources (Search Console, Google Trends, mined questions). Returns the stored weekly list. Pass refresh true to run it now, at most once a day per site. '+
      'Rows are saved in a keyword set: pass keywordSetId and keywordId to keyword_add_to_plan to plan one, or call autoseo_generate_post with the phrase as topic.',
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
        refresh: z.boolean().optional().describe('Run a fresh scan now (once a day per site). Default false returns the stored list.'),
        seeds: z.array(z.string()).max(5).optional().describe("Optional seed phrases for a refresh. Default: the site's own topics."),
      },
    },
    async ({ siteId, refresh, seeds }, extra) =>
      toContent(
        refresh
          ? await api(extra).post('/api/autoseo/rising-phrases/refresh', { siteId, seeds })
          : await api(extra).get(`/api/autoseo/rising-phrases?siteId=${encodeURIComponent(siteId)}`)
      )
  );

  server.registerTool(
    'autoseo_generate_post',
    {
      title: 'Generate one AutoSEO blog post',
      description:
        'Generate one AI-drafted, answer-shaped blog post for a topic on a connected site and land it ' +
        'as a draft awaiting approval (or a future schedule), this never auto-publishes on its own. ' +
        'schedule is an optional future ISO datetime; omit it to leave the post as an unscheduled draft. ' +
        "Runs the platform's dedup/uniqueness/quality gates before returning and includes jsonldValid " +
        'in the response, reporting whether the generated Article/FAQPage structured data parses ' +
        'cleanly, that\'s what makes a post eligible for AI-answer-engine citation. Source topic from ' +
        'autoseo_propose_topics rather than guessing one. ' +
        WRITING_STYLE_GUIDELINE,
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
        topic: z.string().describe('Target topic/keyword/question, ideally sourced from autoseo_propose_topics'),
        schedule: z.string().optional().describe('Optional future ISO datetime to schedule the generated post'),
      },
    },
    async ({ siteId, topic, schedule }, extra) =>
      toContent(await api(extra).post('/api/autoseo/generate', { siteId, topic, schedule }))
  );

  // ── Keyword research ─────────────────────────────────────────────────────

  server.registerTool(
    'autoseo_import_article',
    {
      title: 'Import one finished article',
      description:
        'Import ONE finished, already-reviewed article and schedule it on a connected site at publishAt. ' +
        'Skips AI generation and the AI editorial review (the content is treated as pre-reviewed, stored with source "import"). ' +
        "The scheduler delivers it through the site's existing publish connection at publishAt like any generated article, " +
        'and the weekly cadence cap does not hold it. Deduped per site by slug: re-sending a live slug returns status "duplicate" ' +
        'and changes nothing, so retries are safe. Counts nothing against the generation quota. Use list_articles with ' +
        'source "import" and status "scheduled" to inspect the queue.',
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
        ...importArticleShape,
      },
    },
    async (args, extra) => toContent(await api(extra).post('/api/autoseo/import', args))
  );

  server.registerTool(
    'autoseo_import_batch',
    {
      title: 'Import up to 50 finished articles',
      description:
        'Import up to 50 finished, already-reviewed articles for one site in a single call; same behavior as ' +
        'autoseo_import_article for each item (skips AI generation and AI review, scheduled at each publishAt, ' +
        'no cadence cap, deduped by slug). One bad item never blocks the others: the response has a per-item result ' +
        '(scheduled, duplicate or rejected with reasons) and a summary. Safe to re-run the whole batch. ' +
        'Keep the request under about 8 MB of Markdown; send large libraries in several batches.',
      inputSchema: {
        siteId: z.string().describe('Site id from autoseo_connect_site / autoseo_list_sites'),
        articles: z.array(z.object(importArticleShape)).min(1).max(50),
      },
    },
    async ({ siteId, articles }, extra) => toContent(await api(extra).post('/api/autoseo/import-batch', { siteId, articles }))
  );

  server.registerTool(
    'keyword_research',
    {
      title: 'Research keyword opportunities',
      description:
        'Research and persist keyword opportunities for a seed keyword or supplied site/URL. Slice A uses ' +
        'AI ideation and returns source="estimated" on every row: volume is a coarse range band and KD is ' +
        'Low/Medium/High, never a fabricated exact number. Exact searchVolume, difficulty and cpc remain null. ' +
        'A future configured live provider can return source="live" with measured values through the same shape. ' +
        'Always relay each row source and never describe estimated bands as measured search data.',
      inputSchema: {
        seed: z.string().min(2).max(500).describe('Seed keyword, domain, or URL to research.'),
        seedKind: z
          .enum(['keyword', 'site'])
          .describe('Site mode uses the supplied label only and does not crawl the site.'),
        country: z.string().length(2).optional().describe('Two-letter country code, default us.'),
        siteId: z
          .string()
          .optional()
          .describe('Optional connected AutoSEO site id to associate with this keyword set.'),
      },
    },
    async ({ seed, seedKind, country, siteId }, extra) =>
      toContent(
        await api(extra).post('/api/keywords/research', { seed, seedKind, country, siteId })
      )
  );

  server.registerTool(
    'keyword_add_to_plan',
    {
      title: 'Add keywords to an AutoSEO content plan',
      description:
        'Add selected persisted keyword rows to an existing AutoSEO content plan. Appends the keyword text to ' +
        'the selected site\'s config.topics and marks those rows in_plan; it does not generate or publish an ' +
        'article. Later AutoSEO generation still lands behind the normal human approval gate.',
      inputSchema: {
        keywordSetId: z.string().describe('Keyword set id returned by keyword_research.'),
        keywordIds: z.array(z.string()).min(1).max(50).describe('Keyword row ids from that same set.'),
        siteId: z.string().describe('Connected AutoSEO site whose content plan receives the keywords.'),
      },
    },
    async ({ keywordSetId, keywordIds, siteId }, extra) =>
      toContent(
        await api(extra).post(`/api/keywords/sets/${encodeURIComponent(keywordSetId)}/add-to-plan`, {
          keywordIds,
          siteId,
        })
      )
  );

  // ── Sources → Posts (TIM-140) ─────────────────────────────────────────────

  server.registerTool(
    'create_posts_from_source',
    {
      title: 'Turn raw material into post drafts',
      description:
        'Turn RAW MATERIAL into platform-native post drafts. Give it one or more URLs, pasted text, or both, and ' +
        'TimeToPost fetches + extracts them, brings out the claims (every claim must be backed by a verbatim quote ' +
        'from the source, unquotable claims are deterministically dropped, so it will not invent facts), plans ' +
        'genuinely DIFFERENT angles across platforms (an X thread and a LinkedIn post never carry the same claims), ' +
        'drafts each one in a real native format, and runs length/groundedness/originality gates. The drafts land ' +
        'PENDING in the human approval queue, this NEVER publishes and never schedules on its own. Returns 202 ' +
        'with an ingestId: poll get_source_status until READY, EMPTY (the page had too little text, ask the user ' +
        'to paste the article text and call again with `text`) or FAILED. Only CONNECTED platforms are drafted for. ' +
        WRITING_STYLE_GUIDELINE,
      inputSchema: {
        urls: z.array(z.string()).max(5).optional().describe('Up to 5 http(s) URLs to read'),
        text: z.string().optional().describe('Pasted raw text to draft from (use when the URL is paywalled or JS-rendered)'),
        title: z.string().optional().describe('Optional title for the pasted text'),
        platforms: z.array(z.enum(['twitter', 'linkedin', 'threads', 'facebook'])).optional(),
        brand: z.string().optional().describe('Optional brand/niche attribution tag'),
        scheduleHint: z.string().optional().describe('"optimal" or a future ISO datetime, applied at approval'),
      },
    },
    async ({ urls, text, title, platforms, brand, scheduleHint }, extra) =>
      toContent(
        await api(extra).post('/api/sources', { urls, text, title, platforms, brand, scheduleHint })
      )
  );

  server.registerTool(
    'get_source_status',
    {
      title: 'Source ingest status',
      description:
        'Poll one source ingest by id (from create_posts_from_source). Returns status (QUEUED → FETCHING → BRIEFING → ' +
        'PLANNING → DRAFTING → READY, or EMPTY/FAILED), the evidence-backed brief, the angle plan, the per-item ' +
        'extraction result ("thin" = that page had under 200 words of real text and was excluded rather than ' +
        'hallucinated from), and the PENDING drafts it produced. A draft with needsFactCheck=true could not be fully ' +
        'verified against the source, tell the human before they approve it.',
      inputSchema: {
        ingestId: z.string().describe('Ingest id returned by create_posts_from_source'),
      },
    },
    async ({ ingestId }, extra) =>
      toContent(await api(extra).get(`/api/sources/${encodeURIComponent(ingestId)}`))
  );

  server.registerTool(
    'list_sources',
    {
      title: 'List source ingests',
      description:
        "List this org's recent source ingests (newest first) with status, planned platforms, draft counts and per-item extraction results. Read-only.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/sources'))
  );

  // ── Instagram DM Funnels M1 (draft/read only; activation is browser-only) ─
  server.registerTool(
    'create_dm_funnel',
    {
      title: 'Create DM funnel draft (Instagram or X)',
      description:
        'Create a DM funnel: an Instagram comment-to-DM funnel (default) or an X keyword rule. scope "account" = keyword rule on EVERY post of the account (no postId; paid plans; one live rule per keyword per account; one DM per person per keyword). scope "post" = one published or scheduled post (postId required; while creating a post use schedule_post dmFunnel). matchMode "exact" (default for account) fires only when the whole comment is the keyword, ignoring case, punctuation, emoji and a leading @mention; "contains" (default for post) fires on the keyword as a whole word. Each match gets one official Private Reply with the rendered {{link}} within seconds; publicReplyTemplate is optional (off when omitted). ON by default (active:false saves it paused); switching on needs a publish-capable token, else it saves paused and dm_funnel_activate turns it on. promoCode (active Stripe promotion code) is added as ?promo= on the redirect. trackClicks (default true) sends a click-tracked go short link tagged by linkTags; list_dm_funnels reports hits, sent and clicks. trackClicks false sends leadUrl exactly (stats tracking "off", clicks null). X (provider "twitter"): integrationId is an X account, the rule covers the whole account (scope and postId are not used), and people DM the keyword to the X account and get one DM back with the link and the line "Reply STOP to opt out". One reply per person per rule per 30 days. The X account must be reconnected once to grant DM reading. dailyCap up to 200 on X (50 on Instagram). publicReplyTemplate on X is optional, at most 240 characters with no link: it posts one public reply when someone replies to the account\'s own post with the keyword.' +
        ' Threads (provider "threads"): people reply to the account\'s own Threads post with the keyword and get one public reply with the link. dmTemplate is the reply text (max 500 characters); dailyCap up to 50.',
      inputSchema: {
        name: z.string().min(1).max(100),
        provider: z
          .enum(['instagram', 'twitter', 'threads'])
          .optional()
          .describe('"instagram" (default), "twitter" for an X keyword rule (people DM the keyword to the X account) or "threads" (people reply to the account\'s own Threads post with the keyword)'),
        integrationId: z.string().describe('Instagram integration id (or X integration id when provider is "twitter") from list_integrations'),
        scope: z
          .enum(['post', 'account'])
          .optional()
          .describe('Instagram: "account" = keyword rule on every post of the account (postId not used); "post" = one post (postId required). Not needed for provider "twitter"'),
        postId: z.string().optional().describe('Published or scheduled Instagram post id from list_posts. Required for scope "post"'),
        matchMode: z
          .enum(['exact', 'contains'])
          .optional()
          .describe('"exact" = the whole comment is the keyword (default for "account"); "contains" = keyword as a whole word (default for "post")'),
        keywords: z.array(z.string().min(1).max(64)).min(1).max(20),
        dmTemplate: z.string().describe('Private reply text with exactly one literal {{link}}'),
        leadUrl: z.string().url().describe('HTTPS destination substituted for {{link}}'),
        publicReplyTemplate: z
          .string()
          .max(500)
          .optional()
          .describe('Optional public reply. Omit to keep public replies off. On X: at most 240 characters, no link'),
        dailyCap: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Most DMs per day. Instagram max 50, X max 200'),
        promoCode: z
          .string()
          .regex(/^[A-Za-z0-9_-]{3,40}$/)
          .optional()
          .describe('Active Stripe promotion code appended as ?promo= so checkout pre-applies it'),
        utmCampaign: z.string().max(60).optional().describe('utm_campaign; defaults to the funnel name'),
        trackClicks: z.boolean().optional().describe('Track link clicks (default true). False sends leadUrl exactly as given: no redirect, no shortener, no added parameters'),
        linkTags: dmLinkTagsInput,
        active: z.boolean().optional().describe('false = save paused; default true (on)'),
      },
    },
    async (
      {
        name,
        provider,
        integrationId,
        scope,
        postId,
        keywords,
        matchMode,
        dmTemplate,
        leadUrl,
        publicReplyTemplate,
        dailyCap,
        promoCode,
        utmCampaign,
        trackClicks,
        linkTags,
        active,
      },
      extra
    ) =>
      toContent(
        await api(extra).post('/api/dm-funnels', {
          name,
          provider,
          integrationId,
          scope,
          postId: provider === 'twitter' || provider === 'threads' || scope === 'account' ? undefined : postId,
          keywords,
          matchMode,
          dmTemplate,
          leadUrl,
          publicReplyTemplate,
          dailyCap,
          promoCode,
          utmCampaign,
          trackClicks,
          linkTags,
          active,
        })
      )
  );

  server.registerTool(
    'list_dm_funnels',
    {
      title: 'List DM funnels (Instagram and X)',
      description:
        "List this organization's DM funnels: Instagram (post funnels and account-wide keyword rules; scopeKey \"post\" or \"account\", matchMode \"exact\" or \"contains\"), including funnelStatus (live | waiting_for_publish | paused), account and post snapshots, keywords, today's reserved send usage, poll errors, and reconnect state. Read-only; switch a funnel on or off with dm_funnel_activate. Each funnel includes stats {hits, sent, clicks, uniqueClicks, tracking}, promoCode, utmCampaign, trackClicks and destinationUrl (the tracked short link when trackClicks is true; the exact leadUrl when trackClicks is false, with stats.tracking \"off\" and clicks null)." +
        " With provider \"twitter\", the list covers X keyword rules, whose stats also include optOuts and publicReplies; people DM the keyword to the X account, a comment or reply on X never triggers a DM, and the X account must be reconnected once to grant DM reading." +
        " With provider \"threads\", the list covers Threads keyword rules: people reply to the account's own Threads post with the keyword and get one public reply with the link.",
      inputSchema: {
        provider: z.enum(['instagram', 'twitter', 'threads']).optional().describe('Only list Instagram funnels, X keyword rules ("twitter") or Threads keyword rules ("threads"). Omit for all'),
        integrationId: z.string().optional(),
        scope: z.enum(['post', 'account']).optional(),
        active: z.boolean().optional(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ provider, integrationId, scope, active, cursor, limit }, extra) => {
      const query = new URLSearchParams();
      if (provider) query.set('provider', provider);
      if (integrationId) query.set('integrationId', integrationId);
      if (scope) query.set('scope', scope);
      if (typeof active === 'boolean') query.set('active', String(active));
      if (cursor) query.set('cursor', cursor);
      if (limit) query.set('limit', String(limit));
      const suffix = query.toString();
      return toContent(await api(extra).get(`/api/dm-funnels${suffix ? `?${suffix}` : ''}`));
    }
  );

  server.registerTool(
    'list_funnel_hits',
    {
      title: 'List DM funnel hits',
      description:
        'List captured comment evidence and delivery outcomes for one DM funnel: commenter, comment id/text, matched keyword, rendered reply snapshots, timestamps, detailed status, and public dmStatus lifecycle including window_expired. Read-only failure-queue visibility; a hit means a matching commenter, not a verified link conversion.' +
        ' For an X rule (provider twitter) a hit is a DM someone sent to the account (sender, message text, status), or kind "public_reply" for the optional public reply to a reply on the account\'s own post; a comment or reply on X never triggers a DM.',
      inputSchema: {
        funnelId: z.string(),
        status: z.string().optional(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ funnelId, status, cursor, limit }, extra) => {
      const query = new URLSearchParams();
      if (status) query.set('status', status);
      if (cursor) query.set('cursor', cursor);
      if (limit) query.set('limit', String(limit));
      const suffix = query.toString();
      return toContent(
        await api(extra).get(
          `/api/dm-funnels/${encodeURIComponent(funnelId)}/hits${suffix ? `?${suffix}` : ''}`
        )
      );
    }
  );
  // ── Reach: summary, posts, hints, creators, inspiration and tests ──────────
  // Same tools as the hosted endpoint (backend/src/mcp/reach-tools.ts). Thin proxies onto
  // /api/analytics/*: org scoping, plan gate, capability checks and spend caps live there.
  const reachRange = z.enum(['7d', '30d']).optional().describe('Window of published posts to read. Default 7d.');
  const reachNetworks = z
    .array(z.enum(['twitter', 'x', 'threads', 'bluesky', 'linkedin', 'facebook', 'mastodon']))
    .max(3)
    .optional()
    .describe('Networks to write for, up to 3. Default ["twitter"]. Text networks only.');
  const reachAccountIds = z
    .array(z.string())
    .optional()
    .describe('Integration ids from list_integrations to post from. Needed when the workspace has more than one account on a chosen network.');
  const reachVideoFields = {
    hook: z.string().max(300).optional().describe('The line said or shown in the first 3 seconds (max 300 characters).'),
    format: z.string().max(120).optional().describe('How the video is built, e.g. "talking head with screen recording" (max 120).'),
    duration_seconds: z.number().int().min(1).max(36000).optional().describe('Length of the video in seconds.'),
    cta: z.string().max(300).optional().describe('The call to action at the end (max 300).'),
    why_it_works: z.string().max(1000).optional().describe('Why the post works, in one or two sentences (max 1000).'),
  };
  const reachView = async (extra: unknown, range: string | undefined, shape: (j: any) => unknown) => {
    const r = await api(extra).get(`/api/analytics/reach?range=${range === '30d' ? '30d' : '7d'}`);
    const j = r.data as any;
    if (!r.ok || !j || j.locked) return toContent(r);
    return toContent({ ...r, data: shape(j) });
  };

  server.registerTool(
    'reach_summary',
    {
      title: 'Reach summary',
      description:
        "Reach overview for the active workspace: the views -> clicks -> landed -> signups -> paid funnel with its biggest drop, and one row per connected account (views, engagement rate, trend, sync errors, disconnected accounts). `series` has totals per daily series (posts, views, medianViews, saves, shares, clicks). A funnel step is null when nothing measures it (never estimated). Use reach_list_posts for the posts and reach_hints for what to do next. On a plan without Reach the answer is {locked: true}.",
      inputSchema: { range: reachRange },
    },
    async ({ range }, extra) =>
      reachView(extra, range, (j) => ({
        locked: false,
        range: j.range,
        generatedAt: j.generatedAt,
        funnel: j.funnel,
        funnelSource: j.funnelSource ?? null,
        trackingSetUp: j.trackingSetUp,
        accounts: j.accounts,
        series: j.series ?? [],
        disconnected: j.disconnected,
        truncated: j.truncated ?? false,
      }))
  );

  server.registerTool(
    'reach_list_posts',
    {
      title: 'Reach posts',
      description:
        "Published posts in the window, most viewed first, each with views per network, engagement rate, seriesId and seriesName when it belongs to a daily series, and its own funnel (clicks, landed, signups, paid from tracked links; null when the post has no tracked link). `counting: true` means the post is younger than 48 hours and its numbers are still moving. On a plan without Reach the answer is {locked: true}.",
      inputSchema: { range: reachRange, limit: z.number().int().min(1).max(50).optional().describe('How many posts. Default 20, at most 50.') },
    },
    async ({ range, limit }, extra) =>
      reachView(extra, range, (j) => {
        const posts = Array.isArray(j.videos) ? j.videos : [];
        return { locked: false, range: j.range, total: posts.length, posts: posts.slice(0, limit ?? 20) };
      })
  );

  server.registerTool(
    'reach_get_post',
    {
      title: 'Reach post detail',
      description:
        "One published post in full: text, numbers per account (views, likes, comments, shares, saves, clicks), funnel totals, the latest tracked clicks with how far each visitor got, a boost link when the network has one, and honest notes about numbers a network does not share. On a plan without Reach the answer is {locked: true}.",
      inputSchema: { post_id: z.string().min(1).describe('Post id from reach_list_posts or list_posts.') },
    },
    async ({ post_id }, extra) => toContent(await api(extra).get(`/api/analytics/reach/videos/${encodeURIComponent(post_id)}`))
  );

  server.registerTool(
    'reach_hints',
    {
      title: 'Reach hints',
      description:
        "What to do next, from the workspace's own numbers: `best` (the post that beat its account's average, with a boost link for Meta or TikTok when one exists), `retire` (a post that underperformed and should not be reposted; `scheduledRepostIds` lists scheduled copies you can cancel with cancel_post) and `weakest` (the account that trails the others). Each is null when no post qualifies. On a plan without Reach the answer is {locked: true}.",
      inputSchema: { range: reachRange },
    },
    async ({ range }, extra) => reachView(extra, range, (j) => ({ locked: false, range: j.range, best: j.best, retire: j.retire, weakest: j.weakest }))
  );

  server.registerTool(
    'list_creators',
    {
      title: 'List creators you watch',
      description:
        "Creators you watch: the public YouTube channels and Instagram accounts this workspace follows. YouTube channels come with their 5 newest videos and public views, likes and comments (refreshed daily). Instagram accounts are kept without numbers or posts (`statsAvailable: false`), because Instagram shares none; use the Reel link with add_inspiration. Each has `network`. Good source of ideas: pass a video URL to add_inspiration. On a plan without Reach the answer is {locked: true}.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/analytics/creators'))
  );

  server.registerTool(
    'add_creator',
    {
      title: 'Add creator',
      description:
        "Start watching a public YouTube channel or Instagram account (up to 10 per workspace). A YouTube channel returns with its 5 newest videos. An Instagram account is stored without numbers or posts (`statsAvailable: false`).",
      inputSchema: {
        channel: z.string().min(1).max(300).describe('YouTube link or handle (https://www.youtube.com/@name), or an Instagram profile link (https://www.instagram.com/name/). With network instagram, @name also works.'),
        network: z.enum(['youtube', 'instagram']).optional().describe('Optional. Detected from the link when omitted.'),
      },
    },
    async ({ channel, network }, extra) => toContent(await api(extra).post('/api/analytics/creators', { input: channel, network }))
  );

  server.registerTool(
    'remove_creator',
    {
      title: 'Remove creator',
      description:
        "Stop watching a creator. Its stored videos are deleted with it.",
      inputSchema: { creator_id: z.string().min(1).describe('Creator id from list_creators.') },
    },
    async ({ creator_id }, extra) => toContent(await api(extra).delete(`/api/analytics/creators/${encodeURIComponent(creator_id)}`))
  );

  server.registerTool(
    'list_inspiration',
    {
      title: 'List inspiration',
      description:
        "The workspace's saved inspiration posts (posts by other people, kept as a starting point), newest first: network, URL, author, text, public numbers when the network shares them, and how many tests each has. `needsText: true` means only the link is stored and the text must be pasted before a test. On a plan without Reach the answer is {locked: true}.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/analytics/reach-lab/inspiration'))
  );

  server.registerTool(
    'add_inspiration',
    {
      title: 'Add inspiration',
      description:
        "Save one post as inspiration from its URL. X posts are read through the workspace's connected X account (text, author, public numbers), or the public embed when no account is connected. Bluesky, YouTube and TikTok are read through their public endpoints. Instagram Reels and posts are read through Instagram's public embed (caption, author, cover image; no numbers). Threads, LinkedIn and other sites do not share post text: pass `text` with what the user copied. The pasted address itself is never opened by the server. Saving the same URL twice returns the existing item and updates the fields passed. For a video, fill hook (the line said in the first 3 seconds), format, duration_seconds, cta (call to action) and why_it_works after watching it. A hook is also saved to the hooks library (list_hooks).",
      inputSchema: {
        url: z.string().min(1).max(500).describe('Link to one post, e.g. https://x.com/name/status/1234567890.'),
        text: z.string().max(5000).optional().describe('Text of the post as the user copied it.'),
        author_handle: z.string().max(60).optional().describe('Author handle, when it is not part of the URL.'),
        ...reachVideoFields,
      },
    },
    async ({ url, text, author_handle, hook, format, duration_seconds, cta, why_it_works }, extra) =>
      toContent(
        await api(extra).post('/api/analytics/reach-lab/inspiration', {
          url,
          text,
          authorHandle: author_handle,
          hook,
          format,
          durationSec: duration_seconds,
          cta,
          whyItWorks: why_it_works,
        })
      )
  );

  server.registerTool(
    'update_inspiration',
    {
      title: 'Update inspiration',
      description:
        "Change a saved inspiration post: its text, or the video fields (hook, format, duration_seconds, cta, why_it_works), or the author handle. Pass only what changes; fields not passed stay as they are. At least one field is needed. A new hook is added to the hooks library.",
      inputSchema: {
        inspiration_id: z.string().min(1).describe('Id from list_inspiration.'),
        text: z.string().max(5000).optional().describe('New text of the post as the user copied it.'),
        author_handle: z.string().max(60).optional().describe('Author handle.'),
        ...reachVideoFields,
      },
    },
    async ({ inspiration_id, text, author_handle, hook, format, duration_seconds, cta, why_it_works }, extra) =>
      toContent(
        await api(extra).patch(`/api/analytics/reach-lab/inspiration/${encodeURIComponent(inspiration_id)}`, {
          text,
          authorHandle: author_handle,
          hook,
          format,
          durationSec: duration_seconds,
          cta,
          whyItWorks: why_it_works,
        })
      )
  );

  server.registerTool(
    'list_hooks',
    {
      title: 'List hooks',
      description:
        "The workspace's hooks library: opening lines that worked, newest first (up to 300), each with its network, note and the saved post it came from. Pass some ids as hook_ids to create_test_from_url. On a plan without Reach the answer is {locked: true}.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/analytics/reach-lab/hooks'))
  );

  server.registerTool(
    'add_hook',
    {
      title: 'Add hook',
      description:
        "Save one opening line to the hooks library (3 to 300 characters, up to 300 hooks). Saving the same line twice returns the existing hook.",
      inputSchema: {
        text: z.string().min(3).max(300).describe('The opening line, as said or written.'),
        note: z.string().max(500).optional().describe('Optional note on why it works.'),
        network: z.string().max(20).optional().describe('Optional network it was seen on, e.g. instagram.'),
        inspiration_id: z.string().optional().describe('Optional saved post (list_inspiration) it came from.'),
      },
    },
    async ({ text, note, network, inspiration_id }, extra) =>
      toContent(await api(extra).post('/api/analytics/reach-lab/hooks', { text, note, network, inspirationId: inspiration_id }))
  );

  server.registerTool(
    'remove_hook',
    {
      title: 'Remove hook',
      description: "Remove a hook from the library.",
      inputSchema: { hook_id: z.string().min(1).describe('Id from list_hooks.') },
    },
    async ({ hook_id }, extra) => toContent(await api(extra).delete(`/api/analytics/reach-lab/hooks/${encodeURIComponent(hook_id)}`))
  );

  server.registerTool(
    'remove_inspiration',
    {
      title: 'Remove inspiration',
      description:
        "Remove a saved inspiration post. Refused when the post has tests, so their results are kept.",
      inputSchema: { inspiration_id: z.string().min(1).describe('Id from list_inspiration.') },
    },
    async ({ inspiration_id }, extra) => toContent(await api(extra).delete(`/api/analytics/reach-lab/inspiration/${encodeURIComponent(inspiration_id)}`))
  );

  server.registerTool(
    'get_ai_usage',
    {
      title: 'Get AI usage',
      description:
        "How much of this month's AI allowance the workspace used. The allowance is one amount covering posts on X, X post reads and stats, spin-off video clips, Shorts video and any writing on a paid outside provider, and is a share of what the plan costs per month. Returns the dollars used and included, the split by kind (`byCategory`: articles, spinoffs, xPosts, xReads, xSync, video, shorts), the part articles may use (`articlesCapUsd`, inside the total), the reset date, and which own-key slots are filled (never a key). When `reached` is true, articles, spin-offs, X stats and video answer 429 or pause until the 1st unless the workspace saved its own provider key (one key slot for writing, one for video). Posts already scheduled on X still go out. Keys can only be added by a workspace owner or admin in the browser, at the `settingsUrl` in the answer: never ask the user to paste a key into the chat.",
      inputSchema: {},
    },
    async (_args, extra) => {
      const r = await api(extra).get('/api/ai-budget');
      const j: any = r.data ?? {};
      if (!r.ok) return toContent(r);
      return toContent({ ...r, data: { ...(j.budget ?? {}), ownKeys: Array.isArray(j.keys) ? j.keys.filter((k: any) => k?.set).map((k: any) => k.provider) : [] } });
    }
  );

  server.registerTool(
    'create_slideshow_test_from_inspiration',
    {
      title: 'Create slideshow test',
      description:
        'Make a test of 5 slide vertical slideshows from a saved inspiration post: hook photo, tips card, phone lock screen with two app notifications, collage, closer photo, rendered as a 12 second video. ' +
        'The call returns once the scripts are written, with status "generating"; test_results shows each variant with its slides when ready. ' +
        'Each finished clip lands in the approval queue as a draft (Instagram drafts are trial reels unless trial_reel is false). This tool never schedules or publishes.',
      inputSchema: {
        inspiration_id: z.string().min(1).describe('Saved inspiration id (list_inspiration).'),
        brand: z.string().min(1).max(1500).describe('Product name, what it is, who it is for and the facts that may be used. Up to 1500 characters.'),
        models: z.array(z.string()).max(3).optional().describe('Writing models, 1 to 3. Leave out for the default; an unknown id answers with the list.'),
        count: z.number().int().min(1).max(3).optional().describe('Slideshows per model. Default 3, at most 6 in total.'),
        app_name: z.string().optional().describe('Name shown on the lock screen notifications. Default: the start of brand.'),
        icon_url: z.string().optional().describe('Public PNG or JPEG app icon for the notifications.'),
        network: z.enum(['instagram', 'tiktok']).optional().describe('Default instagram.'),
        trial_reel: z.boolean().optional().describe('Instagram only: approve as a trial reel. Default true.'),
        destination_url: z.string().optional().describe('Link to track, added to the caption.'),
        account_ids: z.array(z.string()).optional().describe('Integration ids to post from (list_integrations).'),
      },
      annotations: TOOL_ANNOTATIONS.create_slideshow_test_from_inspiration,
    },
    async (a, extra) =>
      toContent(
        await api(extra).post('/api/analytics/reach-lab/slideshow-tests', {
          inspirationId: a.inspiration_id,
          brand: a.brand,
          models: a.models,
          count: a.count,
          appName: a.app_name,
          iconUrl: a.icon_url,
          network: a.network,
          trialReel: a.trial_reel,
          destinationUrl: a.destination_url,
          accountIds: a.account_ids,
        })
      )
  );

  server.registerTool(
    'list_reaction_clips',
    {
      title: 'List reaction clips',
      description:
        'List the reaction hooks library: short silent vertical clips of a person reacting, to open a video with. Includes TimeToPost stock clips and the clips this workspace uploaded. Filter by persona, emotion or style.',
      inputSchema: { persona: z.string().optional(), emotion: z.string().optional(), style: z.string().optional() },
    },
    async (args, extra) => toContent(await api(extra).get(`/api/reaction-clips?${new URLSearchParams(Object.entries(args).filter((e): e is [string, string] => typeof e[1] === 'string'))}`))
  );

  server.registerTool(
    'get_reaction_clip',
    {
      title: 'Get reaction clip',
      description:
        'One reaction clip by id (rh-...), with its video, poster and preview URLs and its licence.',
      inputSchema: { clip_id: z.string().min(1) },
    },
    async ({ clip_id }, extra) => toContent(await api(extra).get(`/api/reaction-clips/${encodeURIComponent(clip_id)}`))
  );

  server.registerTool(
    'add_reaction_clip',
    {
      title: 'Add reaction clip',
      description:
        "Add this workspace's own reaction clip (1 to 15 seconds, MP4, MOV or WebM). First upload it with prepare_media_upload and finalize_media_upload (or upload_media), then pass the media URL. Only add footage the workspace has the rights to.",
      inputSchema: { media_url: z.string().min(1), persona: z.string().optional(), emotion: z.string().optional(), style: z.string().optional() },
    },
    async ({ media_url, persona, emotion, style }, extra) => toContent(await api(extra).post('/api/reaction-clips', { mediaUrl: media_url, persona, emotion, style }))
  );

  server.registerTool(
    'create_reaction_video',
    {
      title: 'Create reaction video',
      description:
        'Make a vertical 1080x1920 video: a reaction clip with a caption for up to 3 seconds, then a cut to the app (1 to 6 screenshots at 2 seconds each, or one screen recording). No AI generation. Upload the screenshots first and pass their media URLs. Returns at once with status "queued"; poll get_reaction_video until "ready". It never publishes: pass the ready mediaUrl to schedule_post or a draft.',
      inputSchema: {
        reaction_clip_id: z.string().min(1).describe('Id from list_reaction_clips.'),
        caption: z.string().min(3).max(80).describe('3 to 80 characters, no emoji.'),
        screenshots: z.array(z.string()).min(1).max(6).optional().describe('Media URLs of PNG, JPEG or WebP screenshots, in order.'),
        recording: z.string().optional().describe('Media URL of one screen recording, instead of screenshots.'),
        music: z.enum(['none', 'soft', 'pulse', 'bright']).optional().describe('Default none (silent track).'),
        test_id: z.string().max(200).optional().describe('Optional test id. The result carries a testMeta object to pass to schedule_post.'),
      },
    },
    async ({ reaction_clip_id, caption, screenshots, recording, music, test_id }, extra) => toContent(await api(extra).post('/api/reaction-videos', { reactionClipId: reaction_clip_id, caption, screenshots, recording, music, testId: test_id }))
  );

  server.registerTool(
    'get_reaction_video',
    {
      title: 'Get reaction video',
      description:
        'Status of one reaction video: queued, rendering, ready (with mediaUrl) or failed (with failReason).',
      inputSchema: { video_id: z.string().min(1) },
    },
    async ({ video_id }, extra) => toContent(await api(extra).get(`/api/reaction-videos/${encodeURIComponent(video_id)}`))
  );

  server.registerTool(
    'research_app',
    {
      title: 'Research app',
      description:
        'Research a working app from its public App Store page and get X drafts back, one per format: snapshot (one post, number first, link in reply 1), teardown (thread: hook, facts, one CTA), studio (the developer and how many apps they run, only when they have 3 or more) and deck (6 card texts to design, swipe-file style). Uses only App Store facts (ratings, price, release and update dates, languages, developer apps). Revenue appears only when you pass revenue with its source. Pass draft_account (an X draft account slug or id) to save the drafts there; draft accounts never schedule or publish. Without it nothing is saved.',
      inputSchema: {
        app: z.string().min(1).describe('App Store link (apps.apple.com/...id123), the numeric id, or the app name.'),
        country: z.string().length(2).optional().describe('Two-letter store country. Default us.'),
        voice: z.enum(['brand', 'founder']).optional().describe('brand = a company account (we), founder = a person (I). Default brand.'),
        formats: z.array(z.enum(['snapshot', 'teardown', 'studio', 'deck'])).min(1).optional().describe('Default all four.'),
        revenue: z.object({ monthly: z.number().positive(), source: z.string().min(1) }).optional().describe('Optional revenue figure with its source. Never estimated by the tool.'),
        cta_url: z.string().optional().describe('Tracked short link for the CTA tweet. Optional.'),
        draft_account: z.string().optional().describe('X draft account slug or id (e.g. ps-timetopostapp-x) to save the drafts into.'),
        test_id: z.string().max(120).optional().describe('Test id stored on each saved draft.'),
        source_url: z.string().optional().describe('Source link stored on each saved draft. Default the App Store link.'),
        strategy_ref: z.string().max(60).optional().describe('Strategy registry id, e.g. S079.'),
        brand: z.string().max(60).optional().describe('Brand stored on each saved draft.'),
      },
    },
    async ({ app, country, voice, formats, revenue, cta_url, draft_account, test_id, source_url, strategy_ref, brand }, extra) =>
      toContent(
        await api(extra).post('/api/app-research', { app, country, voice, formats, revenue, ctaUrl: cta_url, draftAccount: draft_account, testId: test_id, sourceUrl: source_url, strategyRef: strategy_ref, brand })
      )
  );

  server.registerTool(
    'analyze_app_strategy',
    {
      title: 'Analyze App Strategy',
      description: 'Review up to three public app pages and return evidence excerpts, source links, tactics to test and an editorial brief. Reports only what the supplied pages show. Requires Reach. Saves no draft or published content.',
      inputSchema: {
        urls: z.array(z.string().min(1).max(2000)).min(1).max(3).describe('One public app site or store URL, and up to two supporting public pages.'),
      },
    },
    async ({ urls }, extra) => toContent(await api(extra).post('/api/analytics/reach-lab/app-strategy', { urls }))
  );
  server.registerTool(
    'copy_app_strategy',
    {
      title: 'Copy App Strategy',
      description: 'Adapt one observation from analyze_app_strategy into an original draft and Reach test for your product. Rechecks the public evidence first. The draft always waits for approval. Supply a destination URL for click tracking. Each call creates a new test.',
      inputSchema: {
        source_url: z.string().min(1).max(2000).describe('The exact submittedUrl field of the chosen observation returned by analyze_app_strategy.'),
        evidence_id: z.string().regex(/^[a-f0-9]{24}$/).describe('The id of the chosen observation returned by analyze_app_strategy.'),
        product: z.string().max(80).optional().describe('Workspace product slug from list_clone_products.'),
        product_notes: z.string().max(1500).optional().describe('Facts we may use about the target product and its audience. Use this when the product has no workspace profile.'),
        network: z.string().max(40).optional().describe('Text network to draft for. Defaults to twitter.'),
        destination_url: z.string().max(2000).optional().describe('Optional destination for the draft’s tracked link.'),
        account_ids: z.array(z.string().min(1).max(63)).max(5).optional().describe('Optional integration ids from list_integrations for the chosen network.'),
      },
    },
    async ({ source_url, evidence_id, product, product_notes, network, destination_url, account_ids }, extra) => toContent(
      await api(extra).post('/api/analytics/reach-lab/app-strategy/draft', {
        sourceUrl: source_url,
        evidenceId: evidence_id,
        product,
        productNotes: product_notes,
        network,
        destinationUrl: destination_url,
        accountIds: account_ids,
      })
    )
  );

  server.registerTool(
    'create_video_spinoff',
    {
      title: 'Create video spin-off',
      description:
        "Make one short vertical AI video clip for a test. The caption is taken from one of the test's text variants. It takes 1 to 3 minutes: the call returns at once with the variant id and status \"generating\", and test_results shows when the clip is ready. The finished clip lands in the approval queue as a draft tagged to the test, with its own tracked link. This tool never publishes. It uses the workspace's monthly AI allowance. A 429 means the allowance is used up (or a daily or per-test clip limit was reached) and the answer says where to add an own key. Put the words in the caption: generated video cannot be trusted to render text, so the scene should describe visuals only.",
      inputSchema: {
        test_id: z.string().min(1).describe('Test id from list_tests or create_test_from_url.'),
        network: z.enum(['instagram', 'tiktok', 'youtube', 'twitter', 'x', 'facebook', 'threads', 'linkedin']).describe('Network the clip is drafted for (x is accepted as twitter).'),
        variant_id: z.string().optional().describe('Text variant of the test to take the caption from. Default: the first text variant.'),
        scene: z.string().max(600).optional().describe('Optional visual description of the clip. Default: a simple scene that fits the caption.'),
        duration_seconds: z.number().int().min(3).max(10).optional().describe('Clip length. Default 5.'),
        aspect_ratio: z.enum(['9:16', '1:1', '16:9']).optional().describe('Default 9:16 (vertical).'),
        account_ids: reachAccountIds,
      },
    },
    async ({ test_id, network, variant_id, scene, duration_seconds, aspect_ratio, account_ids }, extra) =>
      toContent(
        await api(extra).post(`/api/analytics/reach-lab/tests/${encodeURIComponent(test_id)}/video`, {
          network,
          variantId: variant_id,
          scene,
          durationSec: duration_seconds,
          aspectRatio: aspect_ratio,
          accountIds: account_ids,
        })
      )
  );

  server.registerTool(
    'get_test_settings',
    {
      title: 'Get test settings',
      description:
        "Read the workspace's test settings: whether variants wait in the approval queue (default) or are scheduled at the best times, which writing option is selected, which options are available, and how much of this month's AI allowance is used (`allowance`; the same numbers as get_ai_usage). On a plan without Reach the answer is {locked: true}.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/analytics/reach-lab/settings'))
  );

  server.registerTool(
    'set_test_settings',
    {
      title: 'Set test settings',
      description:
        "Change the workspace's test settings. `auto_schedule: true` makes every future test schedule its variants at the workspace's best times with NO human approval, so it needs a connection that may publish (a draft-only connection gets a 403). `auto_schedule: false` returns to the approval queue.",
      inputSchema: {
        auto_schedule: z.boolean().optional().describe('true = schedule variants without approval. false = approval queue (default).'),
        spinoff_provider: z.string().max(40).optional().describe('Writing option id, one of availableProviders from get_test_settings.'),
      },
    },
    async ({ auto_schedule, spinoff_provider }, extra) =>
      toContent(await api(extra).patch('/api/analytics/reach-lab/settings', { autoSchedule: auto_schedule, spinoffProvider: spinoff_provider }))
  );

  server.registerTool(
    'create_test_from_url',
    {
      title: 'Create test from a post URL',
      description:
        "Copy a post link and test spin-offs of it. Saves the post as inspiration (same reading rules as add_inspiration; an Instagram Reel or post link works as a source, spin-offs are still written for the text networks), writes 2 to 5 new posts on the same idea in the workspace's own voice (its recent posts are read first; no dashes, 0 to 1 hashtag, no links or mentions, never a copy of the source), and creates one draft per variant. Drafts wait in the approval queue (list_approvals, approve_draft) unless the workspace turned on auto-schedule AND this connection may publish. Pass `destination_url` to give each variant its own tracked short link, so test_results can show clicks, signups and paid per variant. Each call uses the workspace's monthly AI allowance (get_ai_usage); a 429 means it is used up until the 1st, and the answer says where the workspace can add its own key. Returns the test with its variants and draft ids.",
      inputSchema: {
        url: z.string().max(500).optional().describe('Link to the post to spin off. Omit when inspiration_id is given.'),
        inspiration_id: z.string().optional().describe('Use a post already saved (list_inspiration) instead of a URL.'),
        text: z.string().max(5000).optional().describe('Text of the source post as the user copied it, for networks that do not share it.'),
        variants: z.number().int().min(2).max(5).optional().describe('Spin-offs per network. Default 3.'),
        networks: reachNetworks,
        destination_url: z.string().url().max(500).optional().describe('https link every variant should send people to.'),
        account_ids: reachAccountIds,
        hook_ids: z.array(z.string()).max(5).optional().describe('Up to 5 hook ids from list_hooks. Some variants open with the same kind of first line, in new words.'),
        direction: z.string().max(300).optional().describe('Optional steer from the user in one sentence.'),
      },
    },
    async ({ url, inspiration_id, text, variants, networks, destination_url, account_ids, direction, hook_ids }, extra) =>
      toContent(
        await api(extra).post('/api/analytics/reach-lab/tests', {
          url,
          inspirationId: inspiration_id,
          text,
          variants,
          networks,
          destinationUrl: destination_url,
          accountIds: account_ids,
          steer: direction,
          hookIds: hook_ids,
        })
      )
  );

  server.registerTool(
    'list_clone_products',
    {
      title: 'List clone products',
      description:
        "Products a post can be cloned for with clone_from_url: the workspace's brands that have a description, plus TimeToPost's own products where the workspace may use them. `defaultProduct` is used when clone_from_url gets no product. On a plan without Reach the answer is {locked: true}.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/analytics/reach-lab/clone-products'))
  );

  server.registerTool(
    'clone_from_url',
    {
      title: 'Clone a post for a product',
      description:
        "Clone what works: turn one post link (X, TikTok, Instagram, YouTube Shorts, LinkedIn, Threads, Bluesky, Pinterest or any page) into a copy of its structure for one of the workspace's products. Saves the post as inspiration (same reading rules as add_inspiration), then returns why the source works, one draft post for the product in the same structure with new words, a video brief (first 2 seconds, beats with timing, what to keep from the source: camera, framing, lighting, pacing; what to swap: product, demo, proof; an original presenter or a screen recording, never the source creator or a lookalike), an image brief and a test id. The draft waits in the approval queue (list_approvals, approve_draft) with the source link and the test id in its testMeta. It is NEVER scheduled or published by this tool, even when auto-schedule is on. For TikTok, Reels and Shorts the network often shares no caption: pass `text` (caption or transcript) or `notes` (what happens in the video), otherwise the answer is 422 text_required. Uses the monthly AI allowance (get_ai_usage). Product default: Clef where available, see list_clone_products.",
      inputSchema: {
        url: z.string().max(2000).optional().describe('Link to the source post. Omit when inspiration_id is given.'),
        inspiration_id: z.string().optional().describe('Use a post already saved (list_inspiration) instead of a URL.'),
        product: z.string().max(60).optional().describe('Product slug from list_clone_products. Default: Clef, else the first product.'),
        product_notes: z.string().max(1500).optional().describe('What the product is, who it is for and the facts that may be used. Needed when the product is not in list_clone_products.'),
        text: z.string().max(5000).optional().describe('Caption or transcript of the source, when the network does not share it.'),
        notes: z.string().max(1500).optional().describe('What happens in the source video, in a line or two.'),
        network: z.enum(['twitter', 'x', 'threads', 'bluesky', 'linkedin', 'facebook', 'mastodon']).optional().describe('Network the draft post is written for. Default twitter (X).'),
        destination_url: z.string().url().max(500).optional().describe('Optional https link added to the draft.'),
        account_ids: reachAccountIds,
        direction: z.string().max(300).optional().describe('Optional steer in one sentence.'),
      },
    },
    async ({ url, inspiration_id, product, product_notes, text, notes, network, destination_url, account_ids, direction }, extra) =>
      toContent(
        await api(extra).post('/api/analytics/reach-lab/clones', {
          url,
          inspirationId: inspiration_id,
          product,
          productNotes: product_notes,
          text,
          notes,
          network,
          destinationUrl: destination_url,
          accountIds: account_ids,
          steer: direction,
          via: 'mcp',
        })
      )
  );

  server.registerTool(
    'list_tests',
    {
      title: 'List tests',
      description:
        "The workspace's tests, newest first (up to 30). Each has its source post, its variants with state (waiting_approval, scheduled, published, rejected, failed) and numbers, the picked winner if decided, and a `suggestion` while it runs. On a plan without Reach the answer is {locked: true}.",
      inputSchema: {},
    },
    async (_args, extra) => toContent(await api(extra).get('/api/analytics/reach-lab/tests'))
  );

  server.registerTool(
    'test_results',
    {
      title: 'Test results',
      description:
        "Results of one test: per variant the text, state, post link, views, engagement rate, and clicks, signups and paid from its tracked link (null when the variant has no tracked link). `counting: true` = published under 48 hours ago. A variant whose post was tagged with testMeta (tag_post_test) also carries model, provider, costUsd and costPerViewUsd. `suggestion` names the variant that is strictly ahead on the deepest step with data (paid, then signups, clicks, views, engagement), or explains why there is no winner yet. On a plan without Reach the answer is {locked: true}.",
      inputSchema: { test_id: z.string().min(1).describe('Test id from list_tests or create_test_from_url.') },
    },
    async ({ test_id }, extra) => toContent(await api(extra).get(`/api/analytics/reach-lab/tests/${encodeURIComponent(test_id)}`))
  );

  server.registerTool(
    'promote_winner',
    {
      title: 'Promote the winning variant',
      description:
        "Close a test with a winner. Without `variant_id` the suggested winner is used (409 when the numbers have not picked one). Losing variants still waiting for approval are withdrawn; scheduled or published posts are left alone. Pass `networks` to also draft the winning text for other networks. Those drafts go to the approval queue and are never published by this tool.",
      inputSchema: {
        test_id: z.string().min(1).describe('Test id.'),
        variant_id: z.string().optional().describe('Pick this variant yourself instead of the suggested one.'),
        networks: reachNetworks,
        account_ids: reachAccountIds,
      },
    },
    async ({ test_id, variant_id, networks, account_ids }, extra) =>
      toContent(
        await api(extra).post(`/api/analytics/reach-lab/tests/${encodeURIComponent(test_id)}/promote`, { variantId: variant_id, networks, accountIds: account_ids })
      )
  );
}

export const TOOL_NAMES = [
  'list_reaction_clips',
  'get_reaction_clip',
  'add_reaction_clip',
  'create_reaction_video',
  'get_reaction_video',
  'research_app',
  'analyze_app_strategy',
  'copy_app_strategy',
  'reach_summary',
  'reach_list_posts',
  'reach_get_post',
  'reach_hints',
  'list_creators',
  'add_creator',
  'remove_creator',
  'list_inspiration',
  'add_inspiration',
  'update_inspiration',
  'list_hooks',
  'add_hook',
  'remove_hook',
  'remove_inspiration',
  'get_ai_usage',
  'create_video_spinoff',
  'create_slideshow_test_from_inspiration',
  'get_test_settings',
  'set_test_settings',
  'create_test_from_url',
  'list_clone_products',
  'clone_from_url',
  'list_tests',
  'test_results',
  'promote_winner',
  'list_lemmy_communities',
  'list_slack_channels',
  'whoami',
  'get_capabilities',
  'prompt_suggest',
  'prompt_library_list',
  'list_integrations',
  'get_tiktok_creator_info',
  'add_to_collection',
  'prepare_media_upload',
  'finalize_media_upload',
  'upload_media',
  'connect_account_link',
  'list_boards',
  'list_posts',
  'get_post',
  'list_accounts',
  'list_account_meta_fields',
  'get_account_meta',
  'set_account_meta',
  'bulk_set_account_meta',
  'get_account_meta_history',
  'get_analytics_by_meta',
  'list_account_meta_presets',
  'get_account_stats',
  'lookup_source_code',
  'export_source_codes',
  'get_conversions_summary',
  'list_conversions',
  'save_account_meta_preset',
  'import_accounts',
  'push_conversions',
  'set_custom_field_def',
  'delete_custom_field_def',
  'set_bio_link',
  'schedule_post',
  'check_post',
  'create_trial_batch',
  'publish_post',
  'update_post',
  'cancel_post',
  'get_engagement_summary',
  'get_optimal_times',
  'scheduler_status',
  'create_digest_drafts',
  'create_drafts',
  'import_posts_csv',
  'read_article_draft',
  'edit_article_draft',
  'review_article_draft',
  'list_articles',
  'get_article',
  'update_article',
  'list_drafts',
  'approve_draft',
  'reject_draft',
  'list_approvals',
  'shorts_generate',
  'generate_short_video',
  'shorts_status',
  'publish_thread',
  'get_post_metrics',
  'list_brands',
  'get_engagement_by_tag',
  'build_in_public_connect_link',
  'build_in_public_status',
  'autoseo_connect_site',
  'autoseo_integration_kit',
  'autoseo_verify_site',
  'autoseo_list_sites',
  'autoseo_configure',
  'autoseo_set_approval_mode',
  'autoseo_auto_configure',
  'autoseo_propose_topics',
  'autoseo_mine_questions',
  'autoseo_rising_phrases',
  'autoseo_generate_post',
  'autoseo_import_article',
  'autoseo_import_batch',
  'keyword_research',
  'keyword_add_to_plan',
  'create_posts_from_source',
  'get_source_status',
  'list_sources',
  'create_dm_funnel',
  'list_dm_funnels',
  'list_funnel_hits',
  'build_in_public_configure',
  'resolve_approval',
  'dm_funnel_activate',
];

/** Subset covering the AutoSEO + keyword planning workflow; see autoseo-tools.ts. */
export const AUTOSEO_TOOL_NAMES = [
  'autoseo_connect_site',
  'autoseo_integration_kit',
  'autoseo_verify_site',
  'autoseo_list_sites',
  'autoseo_configure',
  'autoseo_set_approval_mode',
  'autoseo_auto_configure',
  'autoseo_propose_topics',
  'autoseo_mine_questions',
  'autoseo_rising_phrases',
  'autoseo_generate_post',
  'autoseo_import_article',
  'autoseo_import_batch',
  'keyword_research',
  'keyword_add_to_plan',
];
