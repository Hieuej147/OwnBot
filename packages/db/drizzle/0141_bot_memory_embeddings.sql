CREATE TABLE "bot_memory_embeddings" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"dimension" integer NOT NULL,
	"content_hash" text NOT NULL,
	"embedding" vector(2000) NOT NULL,
	CONSTRAINT "bot_memory_embeddings_user_id_bot_id_memory_id_pk" PRIMARY KEY("user_id","bot_id","memory_id"),
	CONSTRAINT "bot_memory_embeddings_dimension_check" CHECK ("bot_memory_embeddings"."dimension" between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "bot_memory_embeddings" ADD CONSTRAINT "bot_memory_embeddings_memory_fk" FOREIGN KEY ("user_id","bot_id","memory_id") REFERENCES "public"."bot_memories"("user_id","bot_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_memory_embeddings_cosine_idx" ON "bot_memory_embeddings" USING hnsw ("embedding" vector_cosine_ops);