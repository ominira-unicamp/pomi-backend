-- CreateTable
CREATE TABLE "data"."CourseContainment" (
    "id" SERIAL NOT NULL,
    "courseId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourseContainment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "data"."CourseContainmentGroup" (
    "id" SERIAL NOT NULL,
    "containmentId" INTEGER NOT NULL,

    CONSTRAINT "CourseContainmentGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "data"."CourseContainmentMember" (
    "id" SERIAL NOT NULL,
    "groupId" INTEGER NOT NULL,
    "courseId" INTEGER NOT NULL,
    "prerequisiteOnly" BOOLEAN NOT NULL,

    CONSTRAINT "CourseContainmentMember_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CourseContainment_courseId_key" ON "data"."CourseContainment"("courseId");

-- CreateIndex
CREATE INDEX "CourseContainmentGroup_containmentId_idx" ON "data"."CourseContainmentGroup"("containmentId");

-- CreateIndex
CREATE INDEX "CourseContainmentMember_courseId_idx" ON "data"."CourseContainmentMember"("courseId");

-- CreateIndex
CREATE UNIQUE INDEX "CourseContainmentMember_groupId_courseId_prerequisiteOnly_key" ON "data"."CourseContainmentMember"("groupId", "courseId", "prerequisiteOnly");

-- AddForeignKey
ALTER TABLE "data"."CourseContainment" ADD CONSTRAINT "CourseContainment_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "data"."Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data"."CourseContainmentGroup" ADD CONSTRAINT "CourseContainmentGroup_containmentId_fkey" FOREIGN KEY ("containmentId") REFERENCES "data"."CourseContainment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data"."CourseContainmentMember" ADD CONSTRAINT "CourseContainmentMember_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "data"."CourseContainmentGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data"."CourseContainmentMember" ADD CONSTRAINT "CourseContainmentMember_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "data"."Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
