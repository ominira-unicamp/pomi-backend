-- AlterTable
ALTER TABLE "data"."Class" ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "data"."ClassSchedule" ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true;
