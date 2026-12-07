/**
 * Telegram payload types. Incoming updates are validated with Zod (loose objects: unknown fields are
 * kept, because the bot looks at many optional media fields), and the outgoing Bot interface is what
 * all handlers depend on (so tests can inject a fake).
 */
import { z } from "zod";

const userSchema = z.looseObject({
  id: z.number(),
  is_bot: z.boolean().optional(),
  first_name: z.string().default(""),
  last_name: z.string().optional(),
  username: z.string().optional(),
});

const chatSchema = z.looseObject({
  id: z.number(),
  type: z.string().optional(),
  title: z.string().optional(),
  username: z.string().optional(),
});

const photoSizeSchema = z.looseObject({
  file_id: z.string(),
  file_unique_id: z.string(),
  width: z.number().default(0),
  height: z.number().default(0),
  file_size: z.number().optional(),
});

const entitySchema = z.looseObject({ type: z.string(), offset: z.number(), length: z.number() });

const contactSchema = z.looseObject({
  phone_number: z.string().optional(),
  first_name: z.string().default(""),
  last_name: z.string().optional(),
  user_id: z.number().optional(),
});

const forwardOriginSchema = z.looseObject({
  type: z.string().optional(),
  sender_user: userSchema.optional(),
  sender_user_name: z.string().optional(),
});

export const messageSchema = z.looseObject({
  message_id: z.number(),
  date: z.number().optional(),
  chat: chatSchema,
  from: userSchema.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: z.array(entitySchema).optional(),
  photo: z.array(photoSizeSchema).optional(),
  media_group_id: z.string().optional(),
  forward_origin: forwardOriginSchema.optional(),
  contact: contactSchema.optional(),
});

const callbackMessageSchema = z.looseObject({ message_id: z.number(), chat: chatSchema });

export const callbackQuerySchema = z.looseObject({
  id: z.string(),
  from: userSchema,
  message: callbackMessageSchema.optional(),
  data: z.string().optional(),
});

export const updateSchema = z.looseObject({
  update_id: z.number(),
  message: messageSchema.optional(),
  channel_post: messageSchema.optional(),
  callback_query: callbackQuerySchema.optional(),
});

export type TgUser = z.infer<typeof userSchema>;
export type TgChat = z.infer<typeof chatSchema>;
export type TgPhotoSize = z.infer<typeof photoSizeSchema>;
export type TgMessage = z.infer<typeof messageSchema>;
export type TgCallbackQuery = z.infer<typeof callbackQuerySchema>;
export type TgUpdate = z.infer<typeof updateSchema>;

/** The only update kinds the bot ever used (same as allowed_updates of the Python bot). */
export const ALLOWED_UPDATES = ["message", "callback_query", "channel_post"] as const;

export function updateKind(update: TgUpdate): string {
  if (update.message) return "message";
  if (update.callback_query) return "callback_query";
  if (update.channel_post) return "channel_post";
  return "other";
}

// ---- outgoing ---------------------------------------------------------------------------------

export interface InlineButton {
  text: string;
  callback_data: string;
}
export interface InlineKeyboard {
  inline_keyboard: InlineButton[][];
}

export interface SendMessageParams {
  chat_id: number;
  text: string;
  reply_markup?: InlineKeyboard | null;
  parse_mode?: "HTML" | null;
}
export interface EditMessageParams extends SendMessageParams {
  message_id: number;
}
export interface SentMessage {
  message_id: number;
}
export interface TgFile {
  file_id: string;
  file_path?: string;
  file_size?: number;
}
export interface BotCommand {
  command: string;
  description: string;
}
export interface WebhookInfo {
  url: string;
  has_custom_certificate?: boolean;
  pending_update_count: number;
  ip_address?: string;
  last_error_date?: number;
  last_error_message?: string;
  max_connections?: number;
  allowed_updates?: string[];
}

export interface Bot {
  sendMessage(params: SendMessageParams): Promise<SentMessage>;
  editMessageText(params: EditMessageParams): Promise<void>;
  answerCallbackQuery(id: string, text?: string | null, showAlert?: boolean): Promise<void>;
  sendPhoto(params: { chat_id: number; photo: string; caption?: string }): Promise<void>;
  sendMediaGroup(params: {
    chat_id: number;
    media: { type: "photo"; media: string; caption?: string }[];
  }): Promise<void>;
  getFile(fileId: string): Promise<TgFile>;
  /** Returns null when the file is larger than maxBytes. */
  downloadFile(filePath: string, maxBytes: number): Promise<Uint8Array | null>;
  getMe(): Promise<{ id: number; username?: string }>;
  getChat(chatId: number): Promise<unknown>;
  setMyCommands(commands: BotCommand[]): Promise<void>;
  setWebhook(params: {
    url: string;
    secret_token: string;
    allowed_updates: readonly string[];
    drop_pending_updates?: boolean;
    max_connections?: number;
  }): Promise<void>;
  getWebhookInfo(): Promise<WebhookInfo>;
  deleteWebhook(dropPending?: boolean): Promise<void>;
}
