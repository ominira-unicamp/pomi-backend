-- CreateEnum
CREATE TYPE "app"."AcademicOccurrenceOrigin" AS ENUM ('UNKNOWN', 'REGULAR', 'PROFICIENCY', 'CREDIT_TRANSFER');

-- AlterTable
ALTER TABLE "app"."StudentCourseAttempt" ADD COLUMN     "isFromOtherAdmission" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "origin" "app"."AcademicOccurrenceOrigin" NOT NULL DEFAULT 'UNKNOWN';
