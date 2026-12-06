-- AlterTable
ALTER TABLE "app"."DataRevisionState" ADD COLUMN     "publicationsInitialized" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "app"."DataResourcePublication" (
    "datasetEpoch" UUID NOT NULL,
    "resource" VARCHAR(40) NOT NULL,
    "scopeId" INTEGER NOT NULL,
    "revision" BIGINT NOT NULL,
    "observedGeneration" BIGINT NOT NULL,
    "contentHash" VARCHAR(64) NOT NULL,
    "hashSchemaVersion" INTEGER NOT NULL,
    "representationVersion" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataResourcePublication_pkey" PRIMARY KEY ("datasetEpoch","resource","scopeId","revision")
);

-- CreateTable
CREATE TABLE "app"."DataResourcePublicationHead" (
    "resource" VARCHAR(40) NOT NULL,
    "scopeId" INTEGER NOT NULL,
    "datasetEpoch" UUID NOT NULL,
    "revision" BIGINT NOT NULL,
    "processedGeneration" BIGINT NOT NULL,
    "contentHash" VARCHAR(64) NOT NULL,
    "hashSchemaVersion" INTEGER NOT NULL,
    "representationVersion" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataResourcePublicationHead_pkey" PRIMARY KEY ("resource","scopeId")
);

-- CreateTable
CREATE TABLE "app"."DataPublicationBatch" (
    "id" UUID NOT NULL,
    "rootJobId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "publicationCompletedAt" TIMESTAMP(3),
    "recoveredAt" TIMESTAMP(3),

    CONSTRAINT "DataPublicationBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."DataPublicationBatchScope" (
    "batchId" UUID NOT NULL,
    "resource" VARCHAR(40) NOT NULL,
    "scopeId" INTEGER NOT NULL,

    CONSTRAINT "DataPublicationBatchScope_pkey" PRIMARY KEY ("batchId","resource","scopeId")
);

-- CreateIndex
CREATE UNIQUE INDEX "DataPublicationBatch_rootJobId_key" ON "app"."DataPublicationBatch"("rootJobId");

-- CreateIndex
CREATE INDEX "DataPublicationBatchScope_resource_scopeId_idx" ON "app"."DataPublicationBatchScope"("resource", "scopeId");

-- AddForeignKey
ALTER TABLE "app"."DataPublicationBatchScope" ADD CONSTRAINT "DataPublicationBatchScope_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "app"."DataPublicationBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
