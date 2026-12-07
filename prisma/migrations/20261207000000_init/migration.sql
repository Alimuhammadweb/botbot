-- CreateTable
CREATE TABLE "posts" (
    "id" SERIAL NOT NULL,
    "external_id" TEXT NOT NULL,
    "chat_id" BIGINT,
    "message_id" INTEGER,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "media" JSONB,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "admin_message_id" INTEGER,
    "site_ref" TEXT,
    "last_error" TEXT,
    "media_group_id" TEXT,
    "source_title" TEXT,
    "source_date" TIMESTAMPTZ(3),
    "edited_title" TEXT,
    "edited_content" TEXT,
    "language" TEXT,
    "category_key" TEXT,
    "cover_index" INTEGER NOT NULL DEFAULT 0,
    "excluded_images" JSONB,
    "admin_id" BIGINT,
    "article_id" INTEGER,
    "article_status" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "idempotency_key" TEXT,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_state" (
    "admin_id" BIGINT NOT NULL,
    "post_id" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "chat_id" BIGINT,
    "message_id" INTEGER,
    "last_media_group" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_state_pkey" PRIMARY KEY ("admin_id")
);

-- CreateTable
CREATE TABLE "album_parts" (
    "id" SERIAL NOT NULL,
    "chat_id" BIGINT NOT NULL,
    "media_group_id" TEXT NOT NULL,
    "message_id" INTEGER NOT NULL,
    "text" TEXT NOT NULL DEFAULT '',
    "image" JSONB,
    "unsupported" TEXT,
    "source_title" TEXT,
    "msg_date" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "album_parts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_updates" (
    "update_id" BIGINT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'received',
    "error" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "processed_updates_pkey" PRIMARY KEY ("update_id")
);

-- CreateTable
CREATE TABLE "kv_cache" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kv_cache_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "posts_external_id_key" ON "posts"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "posts_idempotency_key_key" ON "posts"("idempotency_key");

-- CreateIndex
CREATE INDEX "posts_status_id_idx" ON "posts"("status", "id");

-- CreateIndex
CREATE INDEX "posts_chat_id_media_group_id_idx" ON "posts"("chat_id", "media_group_id");

-- CreateIndex
CREATE INDEX "posts_admin_id_status_idx" ON "posts"("admin_id", "status");

-- CreateIndex
CREATE INDEX "admin_state_post_id_idx" ON "admin_state"("post_id");

-- CreateIndex
CREATE INDEX "album_parts_received_at_idx" ON "album_parts"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "album_parts_chat_id_media_group_id_message_id_key" ON "album_parts"("chat_id", "media_group_id", "message_id");

-- CreateIndex
CREATE INDEX "processed_updates_received_at_idx" ON "processed_updates"("received_at");
