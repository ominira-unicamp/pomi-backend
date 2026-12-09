-- CreateTable
CREATE TABLE "app"."DataRevisionState" (
    "id" INTEGER NOT NULL,
    "datasetEpoch" UUID NOT NULL,

    CONSTRAINT "DataRevisionState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."DataResourceRevision" (
    "resource" VARCHAR(40) NOT NULL,
    "scopeId" INTEGER NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 1,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataResourceRevision_pkey" PRIMARY KEY ("resource","scopeId")
);

-- CreateTable
CREATE TABLE "app"."DataResourceVerification" (
    "id" UUID NOT NULL,
    "resource" VARCHAR(40) NOT NULL,
    "scopeId" INTEGER NOT NULL,
    "datasetEpoch" UUID NOT NULL,
    "observedRevision" BIGINT NOT NULL,
    "representationVersion" TEXT NOT NULL,
    "hashSchemaVersion" INTEGER NOT NULL,
    "contentHash" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "result" TEXT NOT NULL,

    CONSTRAINT "DataResourceVerification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DataResourceVerification_resource_scopeId_verifiedAt_idx" ON "app"."DataResourceVerification"("resource", "scopeId", "verifiedAt");
