/** Post statuses and record shape (plain numbers instead of Prisma BigInt). */

export const PENDING = "pending";
export const REVIEWING = "reviewing";
export const DRAFTING = "drafting"; // /new: the admin is entering title, text and images
export const AWAITING_CATEGORY = "awaiting_category";
export const AWAITING_CONFIRMATION = "awaiting_confirmation";
export const SENDING = "sending";
export const SENT = "sent";
export const CANCELLED = "cancelled";
export const SKIPPED = "skipped";
export const FAILED = "failed";

export type PostStatus =
  | typeof PENDING
  | typeof REVIEWING
  | typeof DRAFTING
  | typeof AWAITING_CATEGORY
  | typeof AWAITING_CONFIRMATION
  | typeof SENDING
  | typeof SENT
  | typeof CANCELLED
  | typeof SKIPPED
  | typeof FAILED;

export const ALL_STATUSES: readonly PostStatus[] = [
  PENDING, REVIEWING, DRAFTING, AWAITING_CATEGORY, AWAITING_CONFIRMATION, SENDING, SENT, CANCELLED, SKIPPED, FAILED,
];
/** Admin is reviewing (not yet sent). */
export const WORKFLOW: readonly PostStatus[] = [REVIEWING, DRAFTING, AWAITING_CATEGORY, AWAITING_CONFIRMATION];
export const OPEN: readonly PostStatus[] = [PENDING, ...WORKFLOW];
export const OPEN_OR_FAILED: readonly PostStatus[] = [...OPEN, FAILED];
export const TERMINAL: readonly PostStatus[] = [SENT, CANCELLED, SKIPPED];
/** external_id prefix of posts created in the bot with /new. */
export const CREATED_PREFIX = "new:";

export interface PostRecord {
  id: number;
  externalId: string;
  chatId: number | null;
  messageId: number | null;
  title: string;
  content: string;
  media: unknown;
  status: PostStatus | string;
  adminMessageId: number | null;
  siteRef: string | null;
  lastError: string | null;
  mediaGroupId: string | null;
  sourceTitle: string | null;
  sourceDate: Date | null;
  editedTitle: string | null;
  editedContent: string | null;
  language: string | null;
  categoryKey: string | null;
  coverIndex: number;
  excludedImages: unknown;
  adminId: number | null;
  articleId: number | null;
  articleStatus: string | null;
  attempts: number;
  idempotencyKey: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Columns that transition()/updateFields() may change (compile-time replacement for _WRITABLE). */
export type PostFields = Partial<
  Pick<
    PostRecord,
    | "mediaGroupId" | "sourceTitle" | "sourceDate" | "editedTitle" | "editedContent" | "language"
    | "categoryKey" | "coverIndex" | "excludedImages" | "adminId" | "articleId" | "articleStatus"
    | "attempts" | "idempotencyKey" | "notes" | "title" | "content" | "media" | "lastError"
    | "siteRef" | "adminMessageId"
  >
>;

export function isCreated(post: Pick<PostRecord, "externalId">): boolean {
  return String(post.externalId ?? "").startsWith(CREATED_PREFIX);
}
